/**
 * The `appfolio-sdk` CLI. `run()` takes its dependencies (fetch, env, output) so tests can drive it
 * against the mock; `appfolio-sdk.ts` is the thin bin wrapper.
 */
import { cp, mkdir, stat } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { APIError, AppFolioConfigError, AppFolioError } from '../core/errors.ts';
import type { OperationMeta } from '../core/operation.ts';
import { AppFolio } from '../generated/client.ts';
import { operations } from '../generated/operations.ts';

export interface CliDeps {
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
  cwd?: string;
}

const HELP = `appfolio-sdk: tools for the appfolio-sdk SDK

Usage:
  appfolio-sdk doctor [--database <id>] [--json]   Check config, auth, and which endpoints your credential can reach (read-only)
  appfolio-sdk whoami                              Show the developer ID, database, auth mode and token expiry (never secrets)
  appfolio-sdk skill install [--force]             Copy the Claude skill into ./.claude/skills/appfolio-sdk/
  appfolio-sdk --help

Configuration comes from the environment (APPFOLIO_CLIENT_ID, APPFOLIO_CLIENT_SECRET, APPFOLIO_DEVELOPER_ID,
APPFOLIO_DATABASE_ID, APPFOLIO_AUTH=basic for legacy credentials). .env.local and .env in the current directory
are loaded when present, without overriding variables you already set. --env-file <path> loads another file.`;

const HOURLY_LIMIT = 4096;
const FAR_FUTURE = '2099-01-01T00:00:00Z';
/** A well-formed v4 UUID that matches nothing. AppFolio rejects the nil UUID (all zeros) as "not in UUID format". */
const ZERO_ID = '00000000-0000-4000-8000-000000000000';

function mask(value: string | undefined): string {
  if (!value) return '(missing)';
  return value.length <= 8 ? '****' : `${value.slice(0, 4)}…${value.slice(-4)}`;
}

/** The cheapest request that satisfies the endpoint's required filters (ideally returning 0 rows). */
export function probeFilters(meta: OperationMeta): Record<string, string> {
  const group = meta.requiredFilters?.[0] ?? [];
  const filters: Record<string, string> = {};
  for (const name of group) {
    if (/From$/.test(name) || name === 'CreatedAt')
      filters[name] = meta.dateFilters?.[name] ? '2099-01-01' : FAR_FUTURE;
    else if (/To$/.test(name)) filters[name] = meta.dateFilters?.[name] ? '2099-01-02' : '2099-01-02T00:00:00Z';
    else filters[name] = ZERO_ID;
  }
  return filters;
}

export interface ProbeResult {
  operation: string;
  call: string;
  path: string;
  status: 'ok' | 'not_entitled' | 'error';
  httpStatus: number | undefined;
  detail: string;
}

function clientFrom(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch | undefined,
  databaseId?: string,
): AppFolio {
  const auth = env.APPFOLIO_AUTH === 'basic' ? 'basic' : 'oauth';
  return new AppFolio({
    clientId: env.APPFOLIO_CLIENT_ID,
    clientSecret: env.APPFOLIO_CLIENT_SECRET,
    developerId: env.APPFOLIO_DEVELOPER_ID,
    databaseId: databaseId ?? env.APPFOLIO_DATABASE_ID,
    baseURL: env.APPFOLIO_BASE_URL,
    auth,
    logLevel: 'off',
    maxRetries: 2,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

async function doctor(
  args: string[],
  deps: Required<Pick<CliDeps, 'stdout'>> & CliDeps,
  env: Record<string, string | undefined>,
): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { database: { type: 'string' }, json: { type: 'boolean' } },
    allowPositionals: false,
  });
  const out = deps.stdout;
  const names = ['APPFOLIO_CLIENT_ID', 'APPFOLIO_CLIENT_SECRET', 'APPFOLIO_DEVELOPER_ID', 'APPFOLIO_DATABASE_ID'];
  if (!values.json) {
    out('Configuration');
    for (const name of names) out(`  ${name.padEnd(24)} ${env[name] ? 'set' : 'missing'}`);
    out(
      `  ${'auth'.padEnd(24)} ${env.APPFOLIO_AUTH === 'basic' ? 'basic (deprecated; stops working 2027-03-01)' : 'oauth'}`,
    );
  }
  let client: AppFolio;
  try {
    client = clientFrom(env, deps.fetch, values.database);
  } catch (error) {
    deps.stderr?.(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const probes = (Object.values(operations) as OperationMeta[]).filter((m) => m.method === 'GET');
  if (!values.json) {
    out('');
    out(
      `Probing ${probes.length} read endpoints: ${probes.length} requests (${((probes.length / HOURLY_LIMIT) * 100).toFixed(1)}% of the ${HOURLY_LIMIT.toLocaleString('en-US')}/hour limit). Read-only.`,
    );
  }
  if (client.auth === 'oauth') {
    try {
      await client._transport.shared.tokens?.getToken();
      if (!values.json) out('Token: OK');
    } catch (error) {
      deps.stderr?.(`Token request failed: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
  }
  const results: ProbeResult[] = await Promise.all(
    probes.map(async (meta): Promise<ProbeResult> => {
      const call = `appfolio.${meta.resource}.${meta.name}()`;
      try {
        if (meta.unwrapData) {
          await client._transport.request(meta, { pathArgs: [ZERO_ID] });
        } else {
          await client._transport.list(meta, {
            filters: probeFilters(meta),
            ...(meta.pagination?.sizeSettable ? { page: { size: 1 } } : {}),
          });
        }
        return { operation: meta.id, call, path: meta.path, status: 'ok', httpStatus: 200, detail: 'OK' };
      } catch (error) {
        if (error instanceof APIError) {
          if (error.status === 403)
            return {
              operation: meta.id,
              call,
              path: meta.path,
              status: 'not_entitled',
              httpStatus: 403,
              detail: '403 not entitled',
            };
          // Permission is checked before validation: a 400/404/422 means the credential got through.
          if (error.status === 400 || error.status === 404 || error.status === 422)
            return {
              operation: meta.id,
              call,
              path: meta.path,
              status: 'ok',
              httpStatus: error.status,
              detail: `OK (probe answered ${error.status}: ${error.appfolioMessage ?? ''})`,
            };
          return {
            operation: meta.id,
            call,
            path: meta.path,
            status: 'error',
            httpStatus: error.status,
            detail: `${error.status} ${error.appfolioMessage ?? ''}`.trim(),
          };
        }
        const message = error instanceof AppFolioError ? error.message : String(error);
        return { operation: meta.id, call, path: meta.path, status: 'error', httpStatus: undefined, detail: message };
      }
    }),
  );
  results.sort((a, b) => (a.path < b.path ? -1 : 1));
  if (results.some((r) => r.httpStatus === 401)) {
    deps.stderr?.('AppFolio rejected the credential (401). Check APPFOLIO_CLIENT_ID/SECRET and APPFOLIO_DATABASE_ID.');
  }
  if (values.json) {
    out(JSON.stringify({ database: client.databaseId ?? null, auth: client.auth, results }, null, 2));
  } else {
    out('');
    const width = Math.max(...results.map((r) => r.path.length));
    for (const r of results)
      out(
        `  ${r.path.padEnd(width)}  ${r.status === 'ok' ? '✓' : r.status === 'not_entitled' ? '✗' : '!'} ${r.detail}`,
      );
    const count = (s: ProbeResult['status']) => results.filter((r) => r.status === s).length;
    out('');
    out(`${count('ok')} reachable, ${count('not_entitled')} not entitled (403), ${count('error')} other errors.`);
    if (count('not_entitled'))
      out('403s mean your credential lacks that scope: edit it in Developer Space → API Credentials.');
  }
  return results.some((r) => r.httpStatus === 401) ? 1 : 0;
}

async function whoami(
  deps: Required<Pick<CliDeps, 'stdout'>> & CliDeps,
  env: Record<string, string | undefined>,
): Promise<number> {
  let client: AppFolio;
  try {
    client = clientFrom(env, deps.fetch);
  } catch (error) {
    deps.stderr?.(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const out = deps.stdout;
  out(`Auth:         ${client.auth}${client.auth === 'basic' ? ' (deprecated; stops working 2027-03-01)' : ''}`);
  out(`Developer ID: ${env.APPFOLIO_DEVELOPER_ID}`);
  out(`Database ID:  ${client.databaseId ?? '(not used with Basic Auth)'}`);
  out(`Client ID:    ${mask(env.APPFOLIO_CLIENT_ID)}`);
  out(`API:          ${client._transport.config.baseURL}`);
  out(`SDK:          ${AppFolio.VERSION} (spec ${AppFolio.SPEC_VERSION})`);
  if (client.auth === 'oauth') {
    try {
      const tokens = client._transport.shared.tokens;
      await tokens?.getToken();
      const cached = (tokens as unknown as { cached?: { expiresAt: number } }).cached;
      out(`Token:        valid${cached ? `, expires in ${Math.round((cached.expiresAt - Date.now()) / 1000)}s` : ''}`);
    } catch (error) {
      out(`Token:        failed (${error instanceof Error ? error.message : String(error)})`);
      return 1;
    }
  }
  return 0;
}

async function skillInstall(args: string[], deps: Required<Pick<CliDeps, 'stdout'>> & CliDeps): Promise<number> {
  const { values } = parseArgs({ args, options: { force: { type: 'boolean' } }, allowPositionals: false });
  const source = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'skill');
  const target = join(deps.cwd ?? process.cwd(), '.claude', 'skills', 'appfolio-sdk');
  if (!(await stat(source).catch(() => undefined))) {
    deps.stderr?.(`Skill files not found at ${source}.`);
    return 1;
  }
  if ((await stat(target).catch(() => undefined)) && !values.force) {
    deps.stderr?.(`${target} already exists. Re-run with --force to overwrite.`);
    return 1;
  }
  await mkdir(target, { recursive: true });
  await cp(source, target, { recursive: true, force: true });
  deps.stdout(`Installed the appfolio-sdk skill into ${target}`);
  return 0;
}

function loadEnvFiles(cwd: string, extra: string | undefined): void {
  const load = (process as { loadEnvFile?: (path: string) => void }).loadEnvFile;
  if (!load) return;
  for (const file of [extra, join(cwd, '.env.local'), join(cwd, '.env')]) {
    if (!file) continue;
    try {
      load(file);
    } catch {
      // missing file: fine
    }
  }
}

/** Runs the CLI. Resolves to the exit code. */
export async function run(argv: string[], deps: CliDeps = {}): Promise<number> {
  const stdout = deps.stdout ?? ((line: string) => console.log(line));
  const stderr = deps.stderr ?? ((line: string) => console.error(line));
  const io = { ...deps, stdout, stderr };
  const [command, ...rest] = argv;
  let args = rest;
  const envIndex = args.indexOf('--env-file');
  let envFile: string | undefined;
  if (envIndex >= 0) {
    envFile = args[envIndex + 1];
    args = [...args.slice(0, envIndex), ...args.slice(envIndex + 2)];
  }
  if (!deps.env) loadEnvFiles(deps.cwd ?? process.cwd(), envFile);
  const env = deps.env ?? process.env;
  try {
    switch (command) {
      case 'doctor':
        return await doctor(args, io, env);
      case 'whoami':
        return await whoami(io, env);
      case 'skill':
        if (args[0] === 'install') return await skillInstall(args.slice(1), io);
        stderr("Unknown skill command. Did you mean 'appfolio-sdk skill install'?");
        return 2;
      case undefined:
      case '--help':
      case '-h':
      case 'help':
        stdout(HELP);
        return 0;
      default:
        stderr(`Unknown command '${command}'.\n\n${HELP}`);
        return 2;
    }
  } catch (error) {
    stderr(error instanceof AppFolioConfigError || error instanceof AppFolioError ? error.message : String(error));
    return 1;
  }
}

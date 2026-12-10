/**
 * The hint table: a concrete next step for each known failure. Matched in order; first match wins.
 * docs/errors.md is generated from this table.
 */

export interface HintContext {
  status: number;
  message: string;
  path: string;
  method: string;
  databaseId: string | undefined;
  resource: string | undefined;
}

export interface HintRule {
  status: number[];
  /** Matched against AppFolio's message. */
  message?: RegExp;
  /** Matched against the request path. */
  path?: RegExp;
  hint: string | ((ctx: HintContext, match: RegExpExecArray | null) => string);
  /** One line for docs/errors.md. */
  title: string;
}

export const HINTS: HintRule[] = [
  {
    title: 'OAuth token rejected',
    status: [401],
    message: /HTTP Token/i,
    hint: (ctx) =>
      `Check APPFOLIO_CLIENT_ID/APPFOLIO_CLIENT_SECRET, that the credential isn't deleted in Developer Space, and that it's allowed on database ${ctx.databaseId ?? '(APPFOLIO_DATABASE_ID)'}.`,
  },
  {
    title: 'Basic Auth rejected',
    status: [401],
    message: /HTTP Basic/i,
    hint: 'Basic Auth credentials were rejected. Basic Auth stops working on 2027-03-01; switch to OAuth (docs/recipes/oauth-migration.md).',
  },
  {
    title: 'Unauthorized',
    status: [401],
    hint: 'Check APPFOLIO_CLIENT_ID, APPFOLIO_CLIENT_SECRET and APPFOLIO_DEVELOPER_ID.',
  },
  {
    title: 'Not entitled',
    status: [403],
    hint: "Your credential isn't entitled to this endpoint (or attribute). Check its scopes in Developer Space → API Credentials, or run `appfolio-sdk doctor`.",
  },
  {
    title: 'Record not found',
    status: [404],
    hint: (ctx) =>
      `Check the ID in the path exists${ctx.resource ? ` (appfolio.${ctx.resource.split('.')[0]}.retrieve(id) or .list({ filters: { Id } }))` : ''}.`,
  },
  {
    title: 'URL too long',
    status: [414],
    hint: 'Too many IDs in one filter. The SDK splits multi-value filters at maxIdsPerRequest (default 300); lower it, or pass fewer IDs.',
  },
  {
    title: 'Invalid Idempotency-Key',
    status: [400],
    message: /idempotency/i,
    hint: 'An Idempotency-Key must be 1–256 printable ASCII characters.',
  },
  {
    title: 'gl_details rejects a page size',
    status: [400, 422],
    message: /page/i,
    path: /\/gl_details/,
    hint: "gl_details doesn't accept page[size]; leave `page` unset (pages are 1,500 rows).",
  },
  {
    title: 'Idempotency key reused with a different body',
    status: [422],
    message: /idempotency-key reuse/i,
    hint: 'This key was used with a different body in the last 24h. Use a new key, or resend the original body.',
  },
  {
    title: 'Required filter missing',
    status: [422],
    message: /Required filter (\w+) is missing/i,
    hint: (_ctx, m) => `Add filters.${m?.[1] ?? '<name>'}. See the "Required" note on the method's filters type.`,
  },
  {
    title: 'User role',
    status: [422],
    message: /User not found/i,
    hint: 'Assigning a user needs the right AppFolio role (e.g. Leasing Agent for leads, Maintenance Tech for work orders), otherwise AppFolio says "User not found".',
  },
  {
    title: 'Referenced record not found',
    status: [422],
    message: /(\w+) not found/i,
    hint: (_ctx, m) => {
      const thing = (m?.[1] ?? 'record').toLowerCase();
      const resource = { vendor: 'vendors', property: 'properties', unit: 'units', owner: 'owners', tenant: 'tenants' }[
        thing
      ];
      return `Check the ${m?.[1] ?? 'referenced'}Id exists${resource ? ` (appfolio.${resource}.retrieve(id))` : ''}.`;
    },
  },
  {
    title: 'Conflict',
    status: [409],
    hint: 'AppFolio is still processing a request with this Idempotency-Key, or another PATCH to the same record is in flight. The SDK retries a 409 only when it carries Retry-After, and serializes PATCHes to one record within this process; otherwise wait a moment and retry.',
  },
  {
    title: 'Rate limited',
    status: [429],
    hint: 'Limits are 8/s, 256/min and 4,096/h per credential (5 per 15s for gl_details and jobs), and AppFolio can throttle a whole database. The SDK paused all requests; for long syncs set maxRetryAfter: Infinity.',
  },
  {
    title: 'Maintenance or locked data',
    status: [533],
    hint: 'AppFolio maintenance (scheduled 9 PM–4 AM Pacific, usually clears within 5 minutes) or a locked resource. Retry later.',
  },
  {
    title: 'Service unavailable',
    status: [503],
    hint: 'AppFolio is overloaded or in maintenance. Retried with exponential backoff; try again later.',
  },
  {
    title: 'Integration disabled',
    status: [701],
    hint: 'The customer disabled this integration in AppFolio. Not retryable: ask them to re-enable it.',
  },
  {
    title: 'Server error',
    status: [500, 502, 504],
    hint: 'AppFolio server error. Writes carry an Idempotency-Key, but a PATCH/PUT that returned 5xx re-executes on retry.',
  },
];

export function findHint(ctx: HintContext): string | undefined {
  for (const rule of HINTS) {
    if (!rule.status.includes(ctx.status)) continue;
    const match = rule.message ? rule.message.exec(ctx.message) : null;
    if (rule.message && !match) continue;
    if (rule.path && !rule.path.test(ctx.path)) continue;
    return typeof rule.hint === 'function' ? rule.hint(ctx, match) : rule.hint;
  }
  return undefined;
}

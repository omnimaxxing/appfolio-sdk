# Overlays

AppFolio's spec snapshot (`snapshots/<date>/openapi.json` in the private companion repo `appfolio-sdk-private`) is never edited. Everything we know that it doesn't say, or gets wrong, lives in these [OpenAPI Overlay](https://spec.openapis.org/overlay/v1.1.0.html) files. They're applied in filename order by `pnpm spec:apply` (and `pnpm gen`) to produce the built spec (`build/appfolio.openapi.json`, also private).

| File | Job |
|---|---|
| `10-naming.overlay.yaml` | `x-sdk-resource` + `x-sdk-method` on every operation |
| `20-auth.overlay.yaml` | OAuth 2.0 client credentials as the primary scheme; Basic marked deprecated |
| `30-filters.overlay.yaml` | Required filter groups, multi-value filters, enums written in prose |
| `40-pagination.overlay.yaml` | Pagination style per list; `next_page_path` nullable |
| `50-behavior.overlay.yaml` | Rate classes, concurrency, async jobs, idempotency, `retrieve` helpers |
| `60-corrections.overlay.yaml` | Things the spec gets wrong, **each with evidence** |
| `70-sensitive.overlay.yaml` | Fields stripped from responses by default and never logged |
| `80-docs.overlay.yaml` | Endpoint-specific notes and replacements for deprecated methods |

Files 10–70 were first drafted by `packages/codegen/scripts/draft-overlays.ts`, then reviewed and edited by hand. **The YAML is now the source of truth.** Don't re-run the draft script (it refuses to overwrite without `--force`).

## Rules

- **A target that matches nothing fails the build.** That means the spec changed under us: fix the overlay, don't delete the check. `pnpm spec:diff` lists broken targets.
- **Corrections cite evidence** in their `description`: a changelog date, `live <date>` (a read-only `pnpm test:live` run), or production code.
- Supported actions: `update` (deep merge), `remove: true`, and `copy` (needs `overlay: 1.1.0`).
- Merge semantics: objects merge recursively; an array *target* gets the update appended; a nested array inside an object update **replaces** the existing one; primitives are replaced. So if two overlays both set the same list-valued extension, the later file wins.
- JSONPath subset: `$`, `.name`, `['any/name']`, `[0]`, `[*]`, `.*`, and equality filters `[?(@.name=='filters')]`. Use the filter form to reach into `parameters` (never a numeric index, which silently retargets when AppFolio reorders parameters).
- Extensions placed beside a `$ref` are honored by our generator (OpenAPI 3.0 tools would ignore them).

## Extension reference

### On operations

| Extension | Type | Meaning |
|---|---|---|
| `x-sdk-resource` | `string` | Dotted resource path: `bills`, `communityAssociations.violations.attachments` |
| `x-sdk-method` | `string` | One of `list`, `retrieve`, `create`, `update`, `delete`, `put`, `bulkCreate`, `bulkCreateAsync`, `bulkUpdate`, `bulkPut`, `bulkPutAsync` |
| `x-sdk-required-filters` | `string[][]` | Alternatives of filter groups: at least one inner list must be fully present. `[["Id"], ["LastUpdatedAtFrom"]]` = Id **or** LastUpdatedAtFrom; `[["PropertyId", "DateFrom", "DateTo"]]` = all three |
| `x-sdk-pagination` | `{ style: 'next_page_path', defaultSize?, sizeSettable }` or `'none'` | How the list pages. `sizeSettable: false` means never send `page[size]` |
| `x-sdk-response-shape` | `'envelope' \| 'array' \| 'data'` | Set only when known. `data` = `{ data: <record> }` (single-record GET). Unset = parse whatever arrives |
| `x-sdk-rate-class` | `'standard' \| 'gl_details' \| 'jobs'` | Extra rate window (5 per 15s for `gl_details` and `jobs`). Default `standard` |
| `x-sdk-concurrency` | `number` | Max in-flight requests for this operation |
| `x-sdk-async-job` | `{ resultSchema }` | Returns `202 { JobId }`; the SDK returns a `Job` |
| `x-sdk-idempotent` | `boolean` | Send an `Idempotency-Key` (every POST/PATCH/PUT) |
| `x-sdk-retrievable-by` | `{ filter, extraFilters? }` | Generate `retrieve(id)` that lists with `filters[<filter>]=id` plus `extraFilters` |
| `x-sdk-type-base` | `string` | Overrides the base type name derived from the resource (`jobs` → `JobRecord`, because `Job` is the SDK's job handle) |
| `x-sdk-notes` | `string[]` | Extra paragraphs for TSDoc and `api.md` |
| `x-sdk-replacement` | `string` | `resource.method` to use instead of this deprecated operation |

### On filter properties and schema properties

| Extension | Type | Meaning |
|---|---|---|
| `x-sdk-multi` | `true` | Filter accepts several values; the SDK takes an array and comma-joins it |
| `x-sdk-sensitive` | `true` | Stripped from responses unless `sensitiveFields: 'include'`; never logged |
| `x-sdk-wire-format` | `'MM/DD/YYYY' \| 'amount-with-separators'` | The value doesn't follow the documented format |
| `x-sdk-type-name` | `string` | Overrides the generated TypeScript type name |
| `x-sdk-unverified` | `true` | A correction based on inference, pending live verification |

### On the document and security schemes

| Extension | Meaning |
|---|---|
| `x-sdk-headers` (root) | Required headers and when to send them |
| `x-sdk-deprecated`, `x-sdk-sunset` (security scheme) | Basic Auth is deprecated and stops working on `x-sdk-sunset` |
| `x-sdk-snapshot` (`info`, added by the build) | Snapshot date the build came from |

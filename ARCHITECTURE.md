# Invoice AI — Architecture

Upload an invoice (PDF/PNG/JPG), extract its header fields and line items
either deterministically or via an LLM, reconcile the amounts, compare the
two extraction methods, and chat with an AI agent that can pull in live SAP
data about the invoice. Built on SAP's CAP framework (Node.js/TypeScript)
with a UI5 frontend and Anthropic's API for the AI parts.

## Stack

| Layer | Technology |
|---|---|
| Backend framework | SAP CAP (`@sap/cds`), Node.js/TypeScript |
| Database | SQLite (`@cap-js/sqlite`) — dev only |
| Frontend | SAPUI5/OpenUI5 (`sap.m`), TypeScript, XML views |
| AI / LLM | Anthropic SDK (`claude-sonnet-5`) — vision parsing + chat agent |
| Agent tooling | MCP (Model Context Protocol) via `@cap-js/mcp` |
| PDF parsing | `pdf-parse` |

## High-level flow

```
┌─────────────────────┐        OData v4 (CRUD + actions)       ┌──────────────────────────┐
│  UI5 app             │ ───────────────────────────────────▶  │  CAP server (srv/)        │
│  app/invoice-ai       │ ◀───────────────────────────────────  │  InvoiceService            │
│  (App.view.xml +      │        SSE  /chat/stream               │                            │
│   App.controller.ts)  │ ───────────────────────────────────▶  │                            │
└─────────────────────┘                                        └───────────┬──────────────┘
                                                                             │
                          ┌──────────────────────────────────────────────────┼──────────────────┐
                          │                                                  │                   │
                 parse(mode) action                                 chat agent loop      MCP server
                          │                                                  │           (same process,
                  ┌───────┴────────┐                              Anthropic + MCP tools   /mcp/invoice)
                  ▼                ▼                                        │                   ▲
          parsing/local.ts   parsing/vision.ts                    chat/agent.ts ──MCP client──────┘
          (regex/heuristics,  (Anthropic vision,                  chat/mcp-client.ts
           zero-cost, no       structured output,
           network call)      Zod schema)
                  │                │
                  └───────┬────────┘
                           ▼
                  db/schema.cds (SQLite)
                  Invoices, InvoiceItems, ParseRuns, ChatMessages
```

The chat agent is itself an MCP *client* that connects back to the same CAP
process's own MCP *server* endpoint (`/mcp/invoice`, exposed by annotating
`InvoiceService` with `@protocol: ['odata','mcp']` in
[srv/invoice-service.cds](srv/invoice-service.cds)). That indirection is
deliberate: it's the seam where a real S/4HANA service (`S4Service`, planned
as "M4") plugs in later — once it's mounted and MCP-annotated the same way,
the agent's tool list just grows, with no code changes in `chat/agent.ts`.

## Roles and approval workflow

Three business roles, each with its own dashboard:

| Role | Can do | Sees |
|---|---|---|
| **Extractor** | upload, parse (local / AI vision), submit to Validator, delete own drafts | only invoices they uploaded (`createdBy = $user`) |
| **Validator** | correct header fields + line items, approve, reject back to Extractor, chat, read SAP data | every invoice that left draft |
| **Verifier** | check against live S/4 (side panel), assign PO items, create the supplier invoice in S/4, send back to Validator, chat | every invoice that left draft (dashboard defaults to what a Validator approved) |

A fourth, technical role **ChatAgent** is held by the chat agent's MCP
client user (`alice` in dev, see `chat/mcp-client.ts`): read-only, so the
model can never trigger a workflow action or a posting through
`call_action`.

```
            submit                  approve                    postToSap
  draft ───────────▶ pendingValidation ───────▶ pendingVerification ─────────▶ posted
    ▲                   │        ▲                    │
    │ (re-parse,        │reject  │ sendBack           │ (failed post keeps the status,
    │  resubmit)        ▼        └────────────────────┘  sets sapPostingError)
    └──────────── rejected
```

- `Invoices.workflowStatus` is separate from the parse `status`. Every
  transition is a bound action with a role grant (`@restrict` in
  `invoice-service.cds`) plus a state check in `invoice-service.ts`, and
  writes a `WorkflowEvents` row (who, when, from → to, comment) that the
  detail screen shows as History.
- `dashboard(role)` returns the KPI tiles for a role with each tile's count
  *and* the OData `$filter` the UI applies to `/Invoices`, so a tile's
  number and the rows behind it come from one definition (`TILES`).
- **SAP side panel** (`sapData()` → `srv/sap-lookup.ts`): resolves the PO
  (tries the raw number and digits-only), loads PO items, goods receipts
  (101 − 102/122, cancelled ignored), already-invoiced quantity (reversals
  excluded, credit memos subtracted), and posted invoices with the same
  supplier reference for the same vendor - the PO's invoicing party, else its
  supplier (duplicate check); returns pass/warn/fail checks and a
  suggested invoice-line → PO-item mapping.
- **Posting** (`postToSap`, `srv/sap-invoice-post.ts`): deep-inserts
  `INVOICE_HEADERSet` with `ITEM` lines through the custom
  `ZFI_ODATA_INVOICE_POST_SRV` (MIRO, `PostInd = X`, the PDF attached via
  `DocName`/`DocContent`; raw V2 payload, CSRF via `csrf: true` in
  `package.json`). GR-based PO items reference their goods receipt. The
  outcome is read from the returned `MSGS` (BAPI return messages): any
  E/A message is a failure, otherwise the document number comes from the
  header or the success message. The messages and `TranNum` are kept on
  the invoice (`sapMessages`, `sapTranNum`) and shown in the detail header.
  A failure is stored on the invoice (`sapPostingError`) instead of rolling
  back, so it shows up on the Verifier's "Posting failed" tile.
  (`postSupplierInvoice()` in `sap-lookup.ts` is the old
  `API_SUPPLIERINVOICE_PROCESS_SRV` path, no longer called.)
- Dev users (mocked auth, empty password, `package.json#cds.requires.auth`):
  `extractor`/`extractor2`, `validator`/`validator2`, `verifier`/`verifier2`,
  `keyuser` (Extractor + Validator), `admin` (all three; gets a role
  switcher) and `noroles`. `test/roles.http` exercises them.
- Production uses XSUAA (`[production]` auth kind `xsuaa`): `xs-security.json`
  defines one scope + role template per role and the role collections
  `InvoiceAI_Extractor`, `InvoiceAI_Validator`, `InvoiceAI_Verifier` and
  `InvoiceAI_Administrator` (all three) to assign to users in the BTP
  cockpit. Note: the chat agent's MCP client still authenticates with the
  mocked `alice` user, so chat needs a technical-user token (ChatAgent
  scope) before it works in a deployed app.

## Data model (`db/schema.cds`)

- **Invoices** — one row per uploaded document. Extracted header fields
  (`invoiceNumber`, `supplierName`, `netAmount`, …) are denormalized onto
  this row as the "current" answer, alongside `fieldConfidence` and
  `sourceSnippets` (both JSON blobs keyed by field name), `status`
  (`uploaded → parsing → parsed | failed`), `noTextLayer`, and
  `reconciliationOk`.
- **InvoiceItems** — line items for the current/winning extraction.
- **ParseRuns** — full history of every parse attempt (`mode: local | llm`),
  including raw extracted text, the full result JSON, token usage/cost, and
  errors. Compare mode produces two rows for the same invoice so the UI can
  diff them field-by-field.
- **ChatMessages** — chat history per invoice, including a JSON log of tool
  calls the agent made while answering.

## Service layer (`srv/`)

- **`invoice-service.cds`** — declares `InvoiceService` over the schema,
  plus two actions:
  - `uploadInvoice` — single-call base64 upload (avoids a create-then-PUT
    round trip from the UI).
  - `Invoices.parse(mode)` — runs the parser(s) for `local | llm | compare`.
- **`invoice-service.ts`** — implements both actions. `parse` writes a
  `ParseRuns` row per mode invoked, then applies the winning extraction
  (LLM wins in compare mode) onto the `Invoices` header row and replaces its
  `InvoiceItems`. Bookkeeping writes go through `cds.db` directly (bypassing
  the generic CRUD handlers) so they aren't rejected as 404s when no rows
  match yet.
- **`parsing/local.ts`** — deterministic, zero-cost extraction from a
  digital PDF's text layer: label-proximity regex matching per field,
  flexible date/amount normalization, arithmetic reconciliation
  (`net + tax ≈ gross`), and table-based line-item extraction. Flags
  scanned PDFs (`noTextLayer`) instead of guessing.
- **`parsing/vision.ts`** — sends the raw PDF/image to `claude-sonnet-5`
  with a Zod-validated structured-output schema, handling Anthropic's
  document/page/size limits and computing per-call cost from token usage.
- **`parsing/schema.ts`** — the one `InvoiceExtraction` Zod shape both
  parsers return, so compare mode and the confidence UI need no per-mode
  branching. Field-confidence/source-snippet maps use fixed-shape objects
  rather than `z.record()`, and snippets are non-nullable strings — both
  worked around real limits of Anthropic's structured-output support
  (documented inline in the file).
- **`chat/agent.ts`** — `streamChat()`: an async generator running the
  Anthropic tool-use loop against `claude-sonnet-5`, streaming
  `text_delta` / `tool_call` / `done` / `error` events. Tools come from the
  MCP client's `listTools()` (sorted for stable prompt-cache keys); each
  `tool_use` the model emits is dispatched via `mcp.callTool(...)`. System
  prompt embeds the current invoice's header data read-only; chat history
  is persisted to `ChatMessages`.
- **`chat/mcp-client.ts`** — the in-process MCP client hub that connects to
  this same server's `/mcp/invoice` and `/mcp/s4` endpoints, merges their
  (service-prefixed, e.g. `S4Service-query`) tools into one list, and routes
  each call back to the owning server. An unreachable server is reported to
  the agent instead of failing the chat (Anthropic's hosted MCP connector
  can't reach a local, non-public server, hence the manual bridge).
- **`s4-service.cds/.ts`** — `S4Service`: read-only projections onto the S/4
  purchase order, material document (goods receipt) and supplier invoice
  APIs via the `SAPDCD` destination; the agent's system prompt carries the
  field/key conventions and the PO / 3-way-match / duplicate-check recipes.
- **`server.ts`** — adds one custom Express route, `POST /chat/stream`
  (SSE), wired through `cds.middlewares.before` so it still gets CAP's
  auth/context pipeline despite being registered at `bootstrap` time
  (before CAP's own middlewares would otherwise apply).

## Frontend (`app/invoice-ai/`)

Single-view UI5 app (`webapp/view/App.view.xml` +
`webapp/controller/App.controller.ts`, both TypeScript-transpiled via
`ui5-tooling-transpile`). On start it calls `userInfo()` and shows one of
two screens for the current role (multi-role users get a switcher in the
hero bar):

- **Dashboard**: role-specific KPI tiles that double as filters, plus a
  searchable invoice table bound to OData `/Invoices` (the tile's `$filter`
  is applied with `changeParameters`). Extractors get the upload button here.
- **Detail**: header with workflow + parse status and the actions the role
  may take in the current status (parse/submit, edit/approve/reject,
  send back/post), and a two-pane body:
  - left: `IconTabBar` with **Extracted data** (editable for Validators),
    **Ask AI** (chat; Validator/Verifier only, SSE-streamed, parsed
    frame-by-frame in `applyChatFrame`) and **History** (workflow events).
  - right: **Document** preview (the stored file as a blob URL) or
    **SAP data** (checks, PO header, PO items with received/invoiced/open
    quantity, line → PO-item assignment used for posting, duplicates).
    Verifiers land on SAP data, everyone else on the document.
- State lives in a single `JSONModel` (`"view"`) on the controller; invoice
  data itself comes from the `""` (default) OData v4 model declared in
  `manifest.json`, pointed at `/odata/v4/invoice/`.
- **Layout note:** the Fields/Compare tabs use `sap.m.ScrollContainer`
  (not plain CSS overflow) to scroll their content, matching the Chat tab.
  `IconTabBar`'s internal height-stretch mechanism uses
  `position: absolute; inset: 0`, which only resolves against a
  `position: relative` ancestor with a real height — see the comments in
  `webapp/css/style.css` around `.aiTabBar`/`.aiShell` for the two fixes
  this required (a missing `flex: 1` on `.aiShell`, and a positioning
  context for `IconTabBar`'s auto-generated wrapper div).
- **Theme ("Emerald", dark + light):** `webapp/css/style.css` holds the
  app's own `--ai-*` color tokens (dark block on `:root`, light block on
  `html.sapUiTheme-sap_horizon`) plus a few hand-tuned `--sap*` values.
  `webapp/css/horizon-emerald.css` is **generated** by
  `node scripts/generate-theme-palette.mjs` (UI5 dev server running): it
  re-tints every blue Horizon variable to emerald at equal luminance, so
  stock controls (fields, tables, dialogs, buttons) match and keep
  Horizon's contrast ratios. Horizon's runtime CSS declares those variables
  with literal values, so overriding a few base colors does not cascade.
  Re-run the script after a UI5 upgrade. `npx playwright test theme-audit`
  screenshots every role's screens in both modes and fails on horizontal
  overflow, a sideways-scrolled column, low idle fps or any leftover
  stock-Horizon blue.

## Dev workflow

- `npm start` (repo root) — `cds serve`, the full backend on `:4004`
  (OData at `/odata/v4/invoice`, MCP at `/mcp/invoice`, chat at
  `/chat/stream`), serving `app/invoice-ai` too if built, using
  `db/data/*.csv` as seed data (only Settings; the demo invoices live in
  `samples/demo-data/` - copy them into `db/data/` if you want them).
- `npm run watch` (repo root) — same, with live reload (`cds watch`).
- `npm start` inside `app/invoice-ai/` — UI5-only dev server
  (`ui5 serve`); `ui5.yaml` proxies `/odata` and `/chat` to
  `http://localhost:4004`, so the CAP backend must be running separately.
- `npm run seed:samples` (repo root) — `scripts/upload-samples.mjs` posts
  the PDFs in `samples/` to a running backend via `uploadInvoice`.
- `ANTHROPIC_API_KEY` (see `.env.example`) is required for LLM/vision
  parsing and chat. S/4HANA destination variables are reserved for a
  future milestone ("M4") that replaces the in-process MCP server with a
  real `S4Service`.

## Extractor / Validator / Verifier extensions

Implements the module spec (everything except e-mail / Teams intake).

### Extractor
- **Supporting documents** (`Documents` entity, actions `addDocument` /
  `removeDocument` / `setDocumentType`, draft or rejected invoices only):
  PO, contract, timesheet, approval email, other. Text is extracted
  (`srv/documents.ts`: PDF text layer, `.eml` headers + body) and the type is
  detected by keyword rules first; only when they are not confident does a
  `claude-haiku-5-5` call classify it. Shown in the **Attachments** side pane.
- **More extracted fields**: `paymentTerms` (+ derived `paymentTermsDays`),
  a tax breakdown (`InvoiceTaxLines`: VAT/GST/CGST/SGST/IGST/WHT), `unit`
  and `materialNumber` per line, `overallConfidence`, `parsedAt`,
  `extractionDurationMs`. All new schema fields are non-nullable (`""` / `[]`
  = not printed) to stay under the structured-output cap of 16 nullable
  fields (see `srv/parsing/schema.ts`).

### Validator
- **Confidence lock**: header fields and lines whose AI confidence is
  `>= Settings.confidenceThreshold` (default 0.90) are read-only.
  `saveCorrections(header, items, overrides)` rejects a change to a locked
  value (403) unless `overrides` lists it with a reason. Each override writes
  `FieldOverrides` + a `WorkflowEvents('override')` row. Values a human
  already corrected (`Invoices.correctedFields`, `InvoiceItems.correctedBy`)
  are no longer locked. Lines are diffed by `ID`, so line identity survives
  corrections. UI: lock icon + **Unlock** button that asks for the reason.

### Verifier
- **Checks** (`srv/checks.ts`, pure functions; data loading stays in
  `srv/sap-lookup.ts` + `srv/sap-master.ts`), each tagged
  `header | item | tax | system`:
  - header: PO, currency, vendor vs PO / supplier master (blocked, name),
    company code extension, invoice date (missing, future, before PO),
    payment terms (PO vs supplier master), duplicates, attached documents
  - item: PO item mapping, open qty, unit price, qty x price = amount,
    net vs PO, cost objects (G/L + cost center exist / not blocked),
    timesheet hours vs hour-based lines
  - tax: tax codes + rates, tax amount recomputed from PO tax codes, GST
    split (CGST = SGST, not mixed with IGST), intra- vs inter-state vs tax
    code, supplier tax ID vs master, withholding tax
  Every `sapData()` call stores the run in `VerificationResults` and the
  per-category status on the invoice (`headerCheck` / `itemCheck` /
  `taxCheck` / `verificationStatus`). These feed the mismatch tiles. With SAP
  unreachable, a category is never "ok", only "info" (not checked).
- **Master data** (`srv/sap-master.ts`) is read untyped (raw OData V2 GETs) from
  `API_BUSINESS_PARTNER`, `API_GLACCOUNTINCHARTOFACCOUNTS_SRV`,
  `API_COSTCENTER_SRV` (names from `A_CostCenterText`), and tax codes from the custom
  `ZFI_ODATA_INVOICE_POST_SRV/TAX_CODE_HELPSet` (filtered by `PoNumber`; one
  row per PO item with tax code, country, tax procedure and description). That
  service has no rate field, so the rate is read from the description ("Zero
  Rate" / "exempt" -> 0, "19%" -> 19, CGST + SGST percentages added); when it
  states none, the tax-amount check reports `info` instead of guessing. There
  is no local tax-code table.
  G/L accounts are checked at chart-of-accounts level
  (`A_GLAccountInChartOfAccounts`: this S/4 release has no company-code entity
  and no company-code API is active), using
  `package.json#cds.requires.API_GLACCOUNTINCHARTOFACCOUNTS_SRV.chartOfAccounts`
  (one chart, or a map by company code with `"*"` as default). Any lookup that fails degrades to an
  `info` check instead of failing the verification.
- **Predictions** (`srv/predict.ts`, action `predict`, also run after every
  approval): vendor number, PO number, item text, G/L account, cost center.
  Source order: PO, then unambiguous master-data match, then this vendor's
  posting history, then Claude (`Settings.model`) choosing **only among SAP-provided
  candidates** (ids that were not offered are dropped). Verifier values
  (`setPostingData`, edited line fields) are marked `manual` and never
  overwritten.
- **Auto-post** (`srv/autopost.ts`): after `approve`, a background job
  (`cds.spawn`, after commit) verifies, predicts, re-verifies and posts when
  `Settings.autoPostEnabled`, the gross amount is within `autoPostMaxAmount`, and every check
  and line is green. Otherwise it logs `autoPostSkipped` with the reasons.
  Posting status: `sapPostingStatus`, `postingAttempts`, `postedAt`,
  `autoPosted`.
- **Posting payload**: G/L / cost center / item text are added to the ZFI
  `ITEM` lines only when
  `package.json#cds.requires.ZFI_ODATA_INVOICE_POST_SRV.accountAssignment.enabled`
  is true (the custom service's field names must be confirmed first; unknown
  properties make Gateway reject the request).

### Dashboards + AI credits
- `metrics(role, days)` (`srv/metrics.ts`, pure `computeMetrics`) returns the
  KPIs per role for the period. Queue counts ("pending ...") are current;
  everything else counts what happened in the period. Validator productivity
  rows are the user's own, or everyone's for users holding all three roles.
- Every Claude call writes an `AiUsage` row (`srv/ai-usage.ts`: module,
  operation, tokens incl. cache, estimated cost from the price table, credits
  = cost x `Settings.creditsPerUsd`): vision parse, classification, chat (module
  from the invoice status), predictions.
- New filter tiles: Extractor `failed`, Validator `modified`, Verifier
  `headerMismatch` / `itemMismatch` / `taxMismatch` / `autoPosted`.

### Tests
- `npm test`: unit tests for checks, predictions, auto-post decision,
  metrics, document classification, payment terms, local parser, cost
  estimate (`test/unit/`, no server or SAP needed).
- `npm run test:api`: end-to-end workflow against a running server
  (`npx cds-tsx serve --port 4105`, then `API_BASE=http://localhost:4105 npm run test:api`).
  Covers the SAP-unavailable paths, since dev has no SAP destination.

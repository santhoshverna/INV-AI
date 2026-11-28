# Live-SAP browser tests

Playwright tests that run one real supplier invoice through the app against **live S/4 data**:
Extractor → Validator → Verifier, then checks what the Verifier sees.

**Read-only towards SAP.** The suite never posts an invoice: it switches auto-posting off
before approval, never clicks **Create invoice in SAP**, and ends by sending the invoice back.

## Before you run

1. Start the SAP tunnel and keep it running: `npm run tunnel`
2. Put a real invoice PDF in `test/e2e-sap/fixtures/` (git-ignored, never committed).
3. Set the SAP values that invoice must match:

| Variable | Example | Meaning |
|---|---|---|
| `SAP_E2E_PDF` | `test/e2e-sap/fixtures/inv-25009-2.pdf` | the invoice to upload |
| `SAP_E2E_PO` | `8300025009` | its purchase order in S/4 |
| `SAP_E2E_SUPPLIER` | `102514` | the PO's supplier |
| `SAP_E2E_COMPANY_CODE` | `1200` | the PO's company code |
| `SAP_E2E_PARSER` | `local` (default) or `llm` | `llm` = AI Vision, needs `SAP_E2E_AI=1` |
| `SAP_E2E_AI` | `1` | also run the Ask AI test: **real Claude call, uses AI credits** |

Without these variables the whole suite is skipped with a message saying what's missing.

## Run

PowerShell:

```powershell
$env:SAP_E2E_PDF="test/e2e-sap/fixtures/inv-25009-2.pdf"; $env:SAP_E2E_PO="8300025009"
$env:SAP_E2E_SUPPLIER="102514"; $env:SAP_E2E_COMPANY_CODE="1200"
npm run test:e2e:sap                 # headless
npm run test:e2e:sap -- --headed     # watch it in Chrome
```

The suite starts its own backend (port 4107, `hybrid` profile, fresh in-memory app DB) and
UI (port 8087), so it doesn't touch `npm run hybrid` on 4004. Backend log:
`test/e2e/.tmp/backend-sap.log`; HTML report: `test/e2e/.tmp/report-sap`.

## What it checks

| # | Test | Asserts |
|---|---|---|
| 1 | SAP reachable, test PO exists | PO found in S/4 with the expected supplier and company code; auto-posting off |
| 2 | Extractor uploads, parses, submits | invoice reaches the Validator |
| 3 | Validator approves | background verification + predictions ran against SAP, no "SAP unavailable" |
| 4 | Verifier: SAP data panel | "Live from SAP", Header/Items/Tax summary, PO check OK with PO / company code / supplier, PO header, PO items, line → PO item table, Create button present (not clicked) |
| 5 | Predictions | vendor and PO filled from the PO (rules, source "from PO") |
| 6 | Master data for Ask AI | `getSupplier` returns the supplier with company data; `getTaxCodes` knows every tax code on the PO (reports whether S/4 or the local table answered) |
| 7 | Ask AI (opt-in) | template "Is the PO received?" queries S4Service, names the PO, charges credits |
| 8 | Send back | invoice back with the Validator, nothing posted, no posting attempts |

Test 2 uses the free Local Parser by default. If it reads the PO number differently, test 3
corrects it to `SAP_E2E_PO` (as a Validator correction with a reason) so the rest of the run
is about SAP, not extraction quality.

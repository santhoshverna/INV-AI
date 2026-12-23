# Invoice AI – User Guide

Invoice AI takes a supplier invoice from upload to a posted invoice in SAP.
Every invoice passes through three roles:

```
Extractor  ──submit──▶  Validator  ──approve──▶  Verifier  ──post──▶  SAP
    ▲                       │    ▲                   │
    └──────── reject ───────┘    └──── send back ────┘
```

| Role | Job |
|---|---|
| **Extractor** | Uploads invoices and supporting documents, extracts the data, submits for validation |
| **Validator** | Checks the extracted data against the document, corrects it, approves or rejects |
| **Verifier** | Checks the invoice against SAP, confirms vendor / PO / posting data, posts to SAP |
| **Admin** | Not a workflow step. Manages AI credit limits (the default limit per invoice and extensions for single invoices) and can see every invoice |

You only see the screens for your own role. A user with several roles gets a
role switcher in the top bar. A user with no role sees a message asking them
to contact an administrator.

---

## Starting the app

| Command | Use |
|---|---|
| `npm run tunnel` | Opens the SSH tunnel to SAP. Keep it running. |
| `npm run hybrid` | Runs the app connected to live SAP. Needs the tunnel. |
| `npm run watch` | Runs the app without SAP. Everything works except the live SAP checks and posting. |

Open `http://localhost:4004` in the browser.

AI Vision, Ask AI, AI document classification and AI predictions need an
Anthropic API key in `.env` (`ANTHROPIC_API_KEY`, see `.env.example`). The
Local Parser and all rule-based features work without one.

**Test users** (local development, empty password):

| User | Role |
|---|---|
| `extractor`, `extractor2` | Extractor |
| `validator`, `validator2` | Validator |
| `verifier`, `verifier2` | Verifier |
| `keyuser` | Extractor + Validator |
| `admin` | All three roles + Admin |
| `noroles` | No role (to see the "no role" screen) |

---

## Guided tour

The first time you open the dashboard, and the first time you open an
invoice, a short tour for your role starts by itself. Each step highlights a
part of the screen and explains it. Use **Next**, **Back** or **Skip**.

To see it again, click the **?** button in the top bar. It replays the tour
for the screen you are on.

---

## The dashboard

Every role starts on its dashboard (*My uploads*, *Validation queue* or
*Verification queue*):

- **Header**: your role, the period picker (last 7 / 30 / 90 days, last 12
  months) and, for Extractors, the **Upload invoice** button.
- **Key figures**: headline figures for your role with secondary figures
  underneath, e.g. invoices received and extraction success (Extractor),
  validated / modified / rejected and confidence overrides (Validator),
  posting success rate, mismatches and auto-posted (Verifier). The
  **AI credits** figure shows what the AI calls in your module cost, with the
  approximate USD amount (see [COSTING.md](COSTING.md)).
- **Status tiles**: click a tile to filter the invoice list.

  | Role | Tiles |
  |---|---|
  | Extractor | All my invoices, Drafts, Rejected, Extraction failed, With Validator, With Verifier, Posted to SAP |
  | Validator | All requests, To validate, Modified, Returned, With Verifier, Posted to SAP |
  | Verifier | All requests, To verify, Header / Item / Tax mismatch, Posting failed, Sent back, Auto-posted, Posted to SAP |

- **Invoice list**: search by invoice number, supplier, PO or file name. Click
  a row to open the invoice. **Refresh** reloads the list. The **AI credits**
  column shows the credits each invoice has used and its limit (e.g.
  `12.5 / 100`), in amber from 80% of the limit and in red once it is reached.
- **Validator productivity** (Validator dashboard): approved, rejected,
  corrections, overrides and average minutes per Validator.

### The invoice screen

- **Header**: invoice number, status, the **AI credits** badge (credits used /
  limit for this invoice) and the actions available to your role.
- **Left**: *Extracted data* (header fields with a confidence % per field,
  line items, tax breakdown), *Ask AI* (Validator and Verifier only) and
  *History*.
- **Right**: *Invoice* (the original document), *Attachments* (supporting
  documents) and, for Validators and Verifiers, *SAP data*.

---

## 1. Extractor – upload and hand over

1. Click **Upload invoice** and choose a PDF, PNG or JPG.
2. Pick a parser and click **Parse Invoice**:
   - **Local Parser**: free and instant, for digital PDFs that contain text.
     If the PDF has no text layer (a scan), the app suggests AI Vision.
   - **AI Vision**: for scans, photos and non-English invoices. Uses AI
     credits.
3. Review the result. Each field shows how confident the extraction is:
   green = high, amber = medium, red = low. Payment terms, line items and the
   tax breakdown (VAT / GST / CGST / SGST / IGST / withholding tax) are
   extracted too. A banner shows whether net + tax = gross.
4. *Optional:* open **Attachments**, choose a type or leave **Detect type**,
   and click **Add documents**. Supported types are purchase order, contract,
   timesheet, approval email (`.eml`) and other. The type is detected by
   rules first and by AI only when the rules are unsure; the list shows how
   it was detected, and you can change it.
5. Click **Submit to Validator** and add an optional note. After submitting,
   the invoice can no longer be re-parsed.

**If an invoice comes back rejected** it appears under the *Rejected* tile with
the Validator's reason. Fix it (re-parse or replace attachments) and submit
again. **Extraction failed** lists invoices whose parse failed; try again,
for example with AI Vision. Drafts and rejected invoices can be deleted
(this also removes their parse history and chat messages).

---

## 2. Validator – check and correct

1. Open an invoice from **To validate**. The original document is shown next
   to the extracted data, together with any note from the Extractor.
2. Click **Edit** to correct values:
   - Fields extracted with **at least the confidence threshold** (default
     90%, see Settings) are **locked** (lock icon). To change one, click
     **Unlock** and enter a reason. The reason is stored in the History and
     counted as a confidence override.
   - Fields below the threshold can be edited directly.
   - Lines can be edited, added or removed. High-confidence lines are locked
     in the same way.
   - Corrected values are marked as 100% confidence.
3. Click **Save**.
4. Decide:
   - **Approve**: checks the invoice against SAP and sends it to the
     Verifier. Approval is **refused** while any check is an error. The
     message lists each error. Fix the data (**Edit**) or reject the
     invoice. Errors that stop an invoice include:
     - net + tax does not add up to gross
     - quantity above the goods-received (open) quantity, also summed
       over several lines on the same PO item
     - unit price above the PO price
     - net amount different from the PO value
     - supplier name not matching the PO supplier
     - supplier tax ID missing or not the supplier's
     - a line with no open PO item (for example, the PO item was deleted
       or its goods receipt was cancelled)
     - tax different from what the PO tax codes give (including tax on
       freight), or tax charged on a 0% PO
     - a duplicate invoice

     If SAP itself is unreachable, approval is still possible; the same
     errors then stop the posting.
   - **Reject**: returns it to the Extractor. A reason is required.

**Ask AI**: ask questions about the invoice in plain language, e.g. *"Is this
PO fully received?"*. The assistant can read live SAP data and shows which
SAP query it is running. Every question uses AI credits. Before the first
question, the tab offers ready-made questions for your role. Click one to ask
it:

| Validator | Verifier |
|---|---|
| Summarize this invoice | Ready to post? |
| Check the amounts | Explain the failed checks |
| Review low-confidence fields | Is the PO received? |
| Is the PO received? | Compare payment terms |
| Check the supplier in SAP | Check tax codes and amounts |
| Look for duplicates | Look for duplicates |

---

## 3. Verifier – match with SAP and post

When an invoice is approved, the app automatically checks it against SAP and
prepares predictions, so they are ready when you open it.

1. Open an invoice from **To verify**. The **SAP data** panel shows:
   - **Summary**: *Header / Items / Tax*, each one of *OK*, *Check*,
     *Mismatch* or *Not checked* (SAP data was unavailable).
   - **AI predictions**: the vendor number and PO number, each with its
     source (from invoice, from PO, from master data, from earlier invoices,
     AI or set manually) and confidence. Correct them if needed and click
     **Save**. If a PO was predicted for an invoice without one, click
     **Use prediction**.
   - **Checks**:
     - *Header*: PO, currency, vendor (blocked, name), company code,
       invoice date, payment terms, duplicate invoice (same reference
       **and** same vendor; the same reference from another vendor is
       not a duplicate), attachments
     - *Items*: PO item match (deleted items and items without a goods
       receipt are errors), open quantity, price, quantity × price, net
       amount vs PO value, delivery costs (freight) vs the PO's planned
       delivery costs, G/L account / cost center valid, timesheet hours
     - *Tax*: tax codes, tax amount, GST split, intra- vs inter-state,
       supplier tax ID, withholding tax. Freight is taxed with the tax
       code of the PO item it belongs to. If every PO tax code is 0%
       (e.g. V2 "Input VAT Zero Rate"), no tax is calculated. Any tax or
       gross/net difference on the document is an error, and the invoice
       cannot be approved or posted until it is corrected.
   - **Purchase order**: supplier, invoicing party, company code, payment
     terms, PO date, plant and GR-based invoice verification.
   - **PO items**: ordered / received / invoiced / open quantity and price.
   - **Invoice lines → PO items**: assign each line to a PO item, and check
     or correct the **G/L account**, **cost center** and **item text**.
   - **Possible duplicates** already in SAP.
2. If something is wrong, click **Send back**. The invoice returns to the
   Validator with your reason.
3. If everything is correct, click **Create invoice in SAP** and confirm. If
   checks failed, the confirmation warns you that SAP will likely reject it.
   - **Success**: the SAP document number, fiscal year and company code
     appear in the header and the invoice moves to *Posted to SAP*.
   - **Failure**: SAP's message is shown on the invoice, and it appears
     under the *Posting failed* tile. Fix the cause and post again.

Click **Predict** to run the predictions again, e.g. after correcting the PO.
Values you entered yourself are kept. Predictions use rules first (PO, master
data, earlier invoices) and AI only for what the rules can't decide. If the
invoice is out of AI credits, the rule-based predictions are still made.

---

## AI credits

Every AI call (AI Vision parsing, AI document classification, AI predictions
and Ask AI) is charged to the invoice it belongs to, in **AI credits**. By
default 1 USD of API cost = 100 credits, and each invoice may use 100 credits
(about USD 1). The Local Parser and the rule-based features are free.

- The **AI credits** badge on the invoice shows used / limit.
- When an invoice reaches its limit, AI features for that invoice stop with
  the message *"AI credit limit reached for this invoice … An administrator
  can extend the limit."* Everything that doesn't need AI keeps working.
- **Admin only**: open the invoice and click **Extend credits**, enter the
  additional credits and a reason. The extension is recorded in the History.
  The button is highlighted when the invoice is out of credits.

How credits are calculated and what each model costs: see
[COSTING.md](COSTING.md).

---

## Settings (gear icon, top right)

| Section | Setting | Effect |
|---|---|---|
| Model | **Model** | AI model for AI Vision extraction, AI predictions and Ask AI (Opus 5, Sonnet 5, Haiku 4.5, Fable 5.1) |
| Validation and posting | **Read-only from AI confidence of** | Threshold for locked fields (50–100%, default 90%) |
| | **Post automatically when all SAP checks are green** | Auto-post after approval. Only invoices with every check green and the amount within the limit are posted. Others stay in the queue, and History shows why. |
| | **Auto-post up to gross amount** | Upper limit for auto-posting (only when auto-posting is on) |
| | **AI credits per USD of API cost** | Conversion from API cost to credits (default 100) |
| | **AI credit limit per invoice (0 = unlimited)** | Default credit limit for every invoice (default 100). **Admin only.** |
| Theme | **Dark / Light** | Applied immediately, saved on this device only |

Model and validation settings apply to all users and are saved with **Save**.

---

## History

Every invoice has a **History** tab: upload, parsing, attachments added or
removed, submission, corrections, unlocks with their reasons, approval or
rejection, send back, predictions, vendor / PO set manually, posting attempts
and their results, auto-post decisions and AI credit limit extensions. Notes
entered with submit, approve, reject and send back are shown with them.

---

## Quick reference

| I want to… | Role | Where |
|---|---|---|
| Upload an invoice | Extractor | Dashboard → **Upload invoice** |
| Parse a scan or photo | Extractor | Invoice → **AI Vision** → **Parse Invoice** |
| Attach a PO / contract / timesheet | Extractor | Invoice → **Attachments** → **Add documents** |
| Fix a rejected invoice | Extractor | Tile **Rejected** → open → re-parse → **Submit to Validator** |
| Change a locked value | Validator | **Edit** → **Unlock** → reason → **Save** |
| Ask a question about an invoice | Validator, Verifier | Invoice → **Ask AI** |
| See why an invoice won't post | Verifier | **SAP data** → checks marked *Mismatch* / *Check* |
| Set the vendor or PO by hand | Verifier | **SAP data** → AI predictions → **Save** |
| Post to SAP | Verifier | **Create invoice in SAP** |
| Find failed postings | Verifier | Tile **Posting failed** |
| Turn on auto-posting | Any | Settings → *Post automatically…* |
| Change the AI model | Any | Settings → *Model* |
| Give an invoice more AI credits | Admin | Invoice → **Extend credits** |
| Change the default credit limit | Admin | Settings → *AI credit limit per invoice* |

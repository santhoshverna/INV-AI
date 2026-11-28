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

You only see the screens for your own role. A user with several roles gets a
role switcher in the top bar.

---

## Starting the app

| Command | Use |
|---|---|
| `npm run tunnel` | Opens the SSH tunnel to SAP. Keep it running. |
| `npm run hybrid` | Runs the app connected to live SAP. Needs the tunnel. |
| `npm run watch` | Runs the app without SAP. Everything works except the live SAP checks and posting. |

Open `http://localhost:4004` in the browser.

**Test users** (local development, empty password):

| User | Role |
|---|---|
| `extractor`, `extractor2` | Extractor |
| `validator`, `validator2` | Validator |
| `verifier`, `verifier2` | Verifier |
| `keyuser` | Extractor + Validator |
| `admin` | All three roles |

---

## Guided tour

The first time you open the dashboard, and the first time you open an
invoice, a short tour for your role starts by itself. Each step highlights a
part of the screen and explains it. Use **Next**, **Back** or **Skip**.

To see it again, click the **?** button in the top bar. It replays the tour
for the screen you are on.

---

## The dashboard

Every role starts on its dashboard:

- **Header**: your role, the period picker (7 / 30 / 90 days, 12 months) and,
  for Extractors, the **Upload invoice** button.
- **Overview card**: four headline figures for your role, with secondary
  figures underneath. AI credits show what the AI calls in your module cost.
- **Status tiles**: click a tile to filter the invoice list (e.g. *Drafts*,
  *To validate*, *To verify*, *Tax mismatch*, *Posting failed*).
- **Invoice list**: search by invoice number, supplier, PO or file name. Click a
  row to open the invoice.

### The invoice screen

- **Left**: *Extracted data* (header fields with a confidence % per field, line
  items, tax breakdown), *Ask AI* (Validator and Verifier only) and *History*.
- **Right**: *Invoice* (the original document), *Attachments* (supporting
  documents) and, for Validators and Verifiers, *SAP data*.

---

## 1. Extractor – upload and hand over

1. Click **Upload invoice** and choose a PDF, PNG or JPG.
2. Pick a parser and click **Parse Invoice**:
   - **Local Parser**: free and instant, for digital PDFs that contain text.
   - **AI Vision**: for scans, photos and non-English invoices.
3. Review the result. Each field shows how confident the extraction is:
   green = high, amber = medium, red = low. Payment terms, line items and the
   tax breakdown (VAT / GST / CGST / SGST / IGST / withholding tax) are
   extracted too.
4. *Optional:* open **Attachments**, choose a type or leave **Detect type**,
   and click **Add documents**. Supported types are purchase order, contract,
   timesheet, approval email (`.eml`) and other. The type is detected
   automatically and can be changed in the list.
5. Click **Submit to Validator**.

**If an invoice comes back rejected** it appears under the *Rejected* tile with
the Validator's reason. Fix it (re-parse or replace attachments) and submit
again. Drafts and rejected invoices can also be deleted.

---

## 2. Validator – check and correct

1. Open an invoice from **To validate**. The original document is shown next
   to the extracted data.
2. Click **Edit** to correct values:
   - Fields extracted with **90% confidence or more are locked** (lock icon).
     To change one, click **Unlock** and enter a reason. The reason is stored
     in the History.
   - Fields below 90% can be edited directly.
   - Lines can be edited, added or removed. High-confidence lines are locked
     in the same way.
3. Click **Save**.
4. Decide:
   - **Approve**: sends the invoice to the Verifier.
   - **Reject**: returns it to the Extractor. A reason is required.

**Ask AI**: ask questions about the invoice in plain language, e.g. *"Is this
PO fully received?"*. The assistant can read live SAP data.

---

## 3. Verifier – match with SAP and post

When an invoice is approved, the app automatically checks it against SAP and
prepares predictions, so they are ready when you open it.

1. Open an invoice from **To verify**. The **SAP data** panel shows:
   - **Summary**: *Header / Items / Tax*, each one of *OK*, *Check*,
     *Mismatch* or *Not checked* (SAP data was unavailable).
   - **AI predictions**: the vendor number and PO number, each with its
     source (PO, master data, earlier invoices or AI) and confidence.
     Correct them if needed and click **Save**. If a PO was predicted for an
     invoice without one, click **Use prediction**.
   - **Checks**:
     - *Header*: PO, currency, vendor (blocked, name), company code,
       invoice date, payment terms, duplicate invoice, attachments
     - *Items*: PO item match, open quantity, price, quantity × price,
       G/L account / cost center valid, timesheet hours
     - *Tax*: tax codes, tax amount, GST split, intra- vs inter-state,
       supplier tax ID, withholding tax
   - **PO items**: ordered / received / invoiced / open quantity and price.
   - **Invoice lines → PO items**: assign each line to a PO item, and check
     or correct the **G/L account**, **cost center** and **item text**.
2. If something is wrong, click **Send back**. The invoice returns to the
   Validator with your reason.
3. If everything is correct, click **Create invoice in SAP**:
   - **Success**: the SAP document number appears in the header and the
     invoice moves to *Posted to SAP*.
   - **Failure**: SAP's message is shown on the invoice, and it appears
     under the *Posting failed* tile. Fix the cause and post again.

Click **Predict** to run the predictions again, e.g. after correcting the PO.
Values you entered yourself are kept.

---

## Settings (gear icon, top right)

| Setting | Effect |
|---|---|
| **Model** | AI model used for AI Vision extraction and Ask AI |
| **Read-only from AI confidence of** | Threshold for locked fields (default 90%) |
| **Post automatically when all SAP checks are green** | Auto-post after approval. Only invoices with every check green and the amount within the limit are posted. Others stay in the queue, and History shows why. |
| **Auto-post up to gross amount** | Upper limit for auto-posting |
| **AI credits per USD of API cost** | Conversion used for the AI credit figures |
| **Theme** | Dark or light (this device only) |

---

## History

Every invoice has a **History** tab: upload, parsing, attachments added or
removed, submission, corrections, unlocks with their reasons, approval or
rejection, predictions, posting attempts and their results, auto-post
decisions.

---

## Quick reference

| I want to… | Role | Where |
|---|---|---|
| Upload an invoice | Extractor | Dashboard → **Upload invoice** |
| Attach a PO / contract / timesheet | Extractor | Invoice → **Attachments** → **Add documents** |
| Fix a rejected invoice | Extractor | Tile **Rejected** → open → re-parse → **Submit** |
| Change a locked value | Validator | **Edit** → **Unlock** → reason → **Save** |
| See why an invoice won't post | Verifier | **SAP data** → checks marked *Mismatch* / *Check* |
| Set the vendor or PO by hand | Verifier | **SAP data** → AI predictions → **Save** |
| Post to SAP | Verifier | **Create invoice in SAP** |
| Find failed postings | Verifier | Tile **Posting failed** |
| Turn on auto-posting | Any | Settings → *Post automatically…* |

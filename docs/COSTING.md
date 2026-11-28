# Invoice AI – AI Costing

Invoice AI uses Claude (Anthropic API) for some steps. This page explains what
costs money, how the cost is converted into **AI credits**, and how the
per-invoice credit limit works.

---

## What costs money

| Feature | Uses AI? | Model | When it is charged |
|---|---|---|---|
| Local Parser | No | – | Free |
| AI Vision parsing | Yes | Model from Settings | Each **Parse Invoice** with AI Vision |
| Document classification | Only if the rules are unsure | Haiku 5.5 (fixed) | Adding an attachment with **Detect type** when file name and text don't identify it |
| Predictions (vendor, PO, G/L account, cost center, item text) | Only for what the rules can't decide | Model from Settings | After approval, on **Predict**, and before auto-posting |
| Ask AI (chat) | Yes | Model from Settings | Each question (one question can trigger several SAP lookups) |
| SAP checks, posting, dashboards | No | – | Free |

Everything is charged to the invoice it belongs to and to the module the
invoice is in (Extractor, Validator or Verifier), which is what the
**AI credits** figure on each dashboard shows.

---

## From tokens to credits

```
cost (USD) = input tokens        × input price
           + output tokens       × output price
           + cache-read tokens   × input price × 0.1
           + cache-write tokens  × input price × 1.25        (prices per token)

credits    = cost (USD) × "AI credits per USD of API cost"    (default 100)
```

With the default setting **1 USD = 100 credits**, so **1 credit = USD 0.01**.
The rate is the same for every model; a more expensive model simply uses more
credits for the same work.

The cost is an **estimate** based on Anthropic's published list prices, held
in the price table in `srv/ai-usage.ts`. The actual bill is in the Anthropic
console. When Anthropic changes its prices, update that table.

---

## Prices and credits per model

Prices in USD per million tokens, credits at the default 100 credits per USD.

### Models you can choose in Settings

| Model | Input price | Output price | Input: credits / 1M tokens | Output: credits / 1M tokens | Input tokens per credit | Output tokens per credit |
|---|---|---|---|---|---|---|
| Haiku 4.5 | $1 | $5 | 100 | 500 | 10,000 | 2,000 |
| Sonnet 5 | $2 | $10 | 200 | 1,000 | 5,000 | 1,000 |
| Opus 5 | $5 | $25 | 500 | 2,500 | 2,000 | 400 |
| Fable 5.1 | $10 | $50 | 1,000 | 5,000 | 1,000 | 200 |

### Other models in the price table

| Model | Input price | Output price | Input: credits / 1M tokens | Output: credits / 1M tokens |
|---|---|---|---|---|
| Haiku 5.5 (document classification) | $0.10 | $0.50 | 10 | 50 |
| Sonnet 5.5 | $2 | $10 | 200 | 1,000 |
| Sonnet 4.6 | $3 | $15 | 300 | 1,500 |
| Opus 5.5 | $4 | $20 | 400 | 2,000 |
| Opus 4.8 | $5 | $25 | 500 | 2,500 |
| Fable 5 | $10 | $50 | 1,000 | 5,000 |
| Fable 5.2 | $8 | $40 | 800 | 4,000 |
| Unknown model (fallback) | $2 | $10 | 200 | 1,000 |

**Prompt caching:** tokens read from the cache cost 10% of the input price;
tokens written to the cache cost 125% of the input price.

---

## Example: one AI Vision parse

Illustrative only: a one-page invoice at about 5,000 input tokens and
1,000 output tokens. Image-heavy or multi-page PDFs use more.

| Model | Cost per parse | Credits per parse | Parses within the default 100-credit limit |
|---|---|---|---|
| Haiku 4.5 | $0.010 | 1 | ~100 |
| Sonnet 5 | $0.020 | 2 | ~50 |
| Opus 5 | $0.050 | 5 | ~20 |
| Fable 5.1 | $0.100 | 10 | ~10 |

Ask AI questions usually cost more than a parse, because each SAP lookup the
assistant makes sends the conversation again (up to 14 lookups per question).

---

## Credit limit per invoice

| Setting | Default | Who can change it |
|---|---|---|
| AI credits per USD of API cost | 100 | Any user with access to Settings |
| AI credit limit per invoice (0 = unlimited) | 100 credits (≈ USD 1) | Admin only |

- The limit is checked **before** each AI call. When an invoice has used its
  credits, AI Vision, AI classification, AI predictions and Ask AI stop for
  that invoice with *"AI credit limit reached for this invoice … An
  administrator can extend the limit."* Rule-based features keep working:
  predictions fall back to their rule-based results.
- A single call that is already running is allowed to finish, so an invoice
  can end slightly above its limit.
- An **Admin** can raise the limit of one invoice with **Extend credits**
  (additional credits + reason, recorded in the History).
- The two settings are linked: the limit is in credits, so changing the
  credits-per-USD rate changes the dollar cap. At 1,000 credits per USD the
  same 100-credit limit allows only about USD 0.10 per invoice.

---

## Keeping costs down

- Use the **Local Parser** for digital PDFs; use AI Vision only for scans,
  photos and non-English invoices.
- Pick the cheapest model that parses your invoices well. Haiku 4.5 costs a
  fifth of Opus 5 and a tenth of Fable 5.1.
- Choose the attachment type yourself instead of **Detect type** when you
  know it (classification is cheap, but free if you set it).
- Ask AI is the most variable cost; the per-invoice limit caps it.

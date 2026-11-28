import { before, test } from "node:test";
import assert from "node:assert/strict";
import cds from "@sap/cds";
import {
  assertCreditBudget, CreditLimitError, creditLimitMessage, effectiveCreditLimit, getInvoiceCredits,
} from "../../srv/ai-usage.js";

const INV = "invoiceai.Invoices";
const USAGE = "invoiceai.AiUsage";

before(async () => {
  // In-memory SQLite with the real schema; no server, no Anthropic calls. Tables are created from
  // the compiled DDL directly (no seed CSVs) and the Settings row is inserted here.
  const csn = await cds.load("db");
  cds.model = cds.compile.for.nodejs(csn);
  cds.env.requires.db = { kind: "sqlite", impl: "@cap-js/sqlite", credentials: { url: ":memory:" } } as never;
  const db = await cds.connect.to("db");
  for (const ddl of cds.compile.to.sql(csn) as unknown as string[]) await db.run(ddl);
  await db.run(INSERT.into("invoiceai.Settings").entries({ ID: "default", model: "claude-sonnet-5", creditsPerUsd: 100, invoiceCreditLimit: 100 }));
});

const newInvoice = async (creditLimit: number | null = null) => {
  const ID = cds.utils.uuid();
  await cds.db.run(INSERT.into(INV).entries({ ID, fileName: "x.pdf", mimeType: "application/pdf", creditLimit }));
  return ID;
};
const spend = (invoice_ID: string, credits: number) =>
  cds.db.run(INSERT.into(USAGE).entries({ invoice_ID, module: "extractor", operation: "parse", model: "claude-sonnet-5", credits }));

test("effective limit: invoice override, else settings default; 0 = unlimited", () => {
  assert.equal(effectiveCreditLimit(null, 100), 100);
  assert.equal(effectiveCreditLimit("150.00", 100), 150);
  assert.equal(effectiveCreditLimit(null, 0), Infinity);
  assert.equal(effectiveCreditLimit(0, 100), Infinity);
  assert.match(creditLimitMessage({ used: 101.5, limit: 100 }), /used 101\.50 of 100\.00 credits/);
});

test("budget sums AiUsage credits of that invoice only", async () => {
  const a = await newInvoice();
  const b = await newInvoice();
  await spend(a, 30);
  await spend(a, 12.5);
  await spend(b, 99);
  const budget = await getInvoiceCredits(a);
  assert.equal(budget.used, 42.5);
  assert.equal(budget.limit, 100);
  assert.equal(budget.remaining, 57.5);
  assert.equal(budget.creditsPerUsd, 100);
});

test("assertCreditBudget blocks at the limit and honours a per-invoice extension", async () => {
  const id = await newInvoice();
  await spend(id, 100);
  await assert.rejects(assertCreditBudget(id), (err: unknown) => err instanceof CreditLimitError && err.code === 429);

  await cds.db.run(UPDATE(INV, id).with({ creditLimit: 150 }));
  assert.equal((await assertCreditBudget(id)).remaining, 50);
});

test("global limit 0 means unlimited", async () => {
  const id = await newInvoice();
  await spend(id, 10_000);
  await cds.db.run(UPDATE("invoiceai.Settings").set({ invoiceCreditLimit: 0 }).where({ ID: "default" }));
  try {
    assert.equal((await assertCreditBudget(id)).limit, Infinity);
  } finally {
    await cds.db.run(UPDATE("invoiceai.Settings").set({ invoiceCreditLimit: 100 }).where({ ID: "default" }));
  }
});

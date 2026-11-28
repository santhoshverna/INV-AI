/**
 * Test-only server hooks, loaded into the e2e backend process via NODE_OPTIONS
 * by start-backend.mjs - never part of the app itself.
 *
 *   POST /e2e/ai-usage { invoiceId, credits, operation? }
 *     Records AI usage for an invoice, standing in for real Claude calls so the
 *     credit-limit behaviour can be tested without an API key or cost.
 */
import cds from "@sap/cds";

// NODE_OPTIONS also reaches npx and the cds CLI wrapper; only hook the server.
if (process.argv.some((a) => a === "serve")) {
  cds.on("bootstrap", (app) => {
    app.post("/e2e/ai-usage", async (req, res) => {
      try {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const { invoiceId, credits, operation = "parse" } = JSON.parse(Buffer.concat(chunks).toString() || "{}");
        await cds.db.run(
          INSERT.into("invoiceai.AiUsage").entries({
            invoice_ID: invoiceId, module: "extractor", operation, model: "claude-sonnet-5",
            tokensIn: 0, tokensOut: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
            costUsd: credits / 100, credits, user: "e2e",
          }),
        );
        res.status(204).end();
      } catch (err) {
        res.status(500).json({ error: String(err?.message ?? err) });
      }
    });
  });
}

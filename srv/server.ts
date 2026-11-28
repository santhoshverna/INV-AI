import cds from "@sap/cds";
import type { Express, Request, Response } from "express";
import express from "express";
import { streamChat } from "./chat/agent.js";
import { preloadPdfWorker } from "./parsing/pdfjs-worker.js";

// Delegate the standard CAP server bootstrap; we only add one custom route
// (see cds.on('bootstrap', ...) below).
export default cds.server;

// @cap-js/cds-types resolves `cds.on` to a narrower overload set here than
// the 'bootstrap' event it documents (a cds-types gap, not a runtime issue -
// `cds.on('bootstrap', ...)` is the standard CAP idiom). Narrow, local cast.
const cdsEvents = cds as unknown as {
  on(event: "bootstrap", listener: (app: Express) => void): unknown;
  on(event: "listening", listener: (info: { server: import("node:http").Server }) => void): unknown;
};

// Node closes idle keep-alive sockets after 5s, while reverse proxies in front
// of this server (the approuter on BTP, ui5-middleware-simpleproxy in local
// dev) pool and reuse those sockets. A request sent on a socket the server is
// closing at that moment fails at the proxy with a 504/502 and never reaches
// CAP - seen locally as random "Parse failed: 504" after a few idle seconds.
// Keep idle sockets open longer than any proxy pool keeps them.
cdsEvents.on("listening", ({ server }) => {
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000; // must exceed keepAliveTimeout
  // Load pdf.js's worker now rather than in the first parse request (see pdfjs-worker.ts).
  void preloadPdfWorker();
});

cdsEvents.on("bootstrap", (app: Express) => {
  // 'bootstrap' fires before CAP adds its own middlewares/routes, so a plain
  // app.post() here would run *ahead* of cds's context/auth chain and never
  // see an authenticated user (cds.context.user stays unset -> ChatMessages
  // would be written as 'anonymous'). Applying cds.middlewares.before
  // (context, trace, auth, ctx_model) explicitly gives this route the same
  // pipeline CAP's own protocol adapters get.
  app.post("/chat/stream", ...cds.middlewares.before, express.json({ limit: "1mb" }), async (req: Request, res: Response) => {
    const { invoiceId, message } = (req.body ?? {}) as { invoiceId?: string; message?: string };
    if (!invoiceId || !message?.trim()) {
      res.status(400).json({ error: "invoiceId and message are required" });
      return;
    }
    const user = cds.context?.user;
    // Mocked basic auth lets credential-less requests through as anonymous
    // instead of challenging them, and the browser only replays its cached
    // Basic credentials (from the /odata login) after a 401 challenge. So
    // challenge anonymous callers here; a 403 would never trigger the retry.
    if (!user?.is("authenticated-user")) {
      const login = (req as Request & { _login?: () => void })._login;
      if (login) login.call(req);
      else res.status(401).json({ error: "Authentication required" });
      return;
    }
    // Chat is a review tool (SAP lookups) - Extractors only upload and submit.
    if (!user.is("Validator") && !user.is("Verifier")) {
      res.status(403).json({ error: "Chat is available to Validators and Verifiers only" });
      return;
    }

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    try {
      for await (const evt of streamChat(invoiceId, message)) {
        switch (evt.type) {
          case "text_delta":
            send("text_delta", { delta: evt.delta });
            break;
          case "tool_call":
            send("tool_call", { name: evt.name, summary: evt.summary });
            break;
          case "usage":
            send("usage", evt.usage);
            break;
          case "error":
            send("error", { message: evt.message });
            break;
          case "done":
            send("done", {});
            break;
        }
      }
    } catch (err) {
      send("error", { message: err instanceof Error ? err.message : String(err) });
    } finally {
      res.end();
    }
  });
});

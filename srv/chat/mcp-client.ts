import cds from "@sap/cds";
import { Client } from "@modelcontextprotocol/client";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

/**
 * The chat agent's MCP client connects back to this same CAP process's own
 * MCP endpoints (served by @cap-js/mcp - see the @protocol annotations on
 * InvoiceService and S4Service; each path is CAP's default mcp-protocol
 * prefix "/mcp" + the service's slugified name). Anthropic's hosted MCP
 * connector only reaches publicly routable servers, so this in-process
 * client - not the hosted connector - is what bridges MCP tools into the
 * Anthropic tool-calling loop in srv/chat/agent.ts.
 *
 * With cds.mcp.prefix = true (package.json) every tool name carries its
 * service name ("InvoiceService-query", "S4Service-query", ...), so the
 * tools of all servers can be merged into one list and each call routed
 * back to the server that owns it. Adding another MCP-exposed service is
 * one entry in MCP_SERVERS.
 */
const MCP_SERVERS = ["invoice", "s4"] as const;

export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

export interface McpToolResult {
  content?: unknown;
  isError?: boolean;
}

export interface McpHub {
  tools: McpTool[];
  /** Per-server usage instructions (from the MCP initialize handshake), keyed by server path. */
  instructions: Record<string, string>;
  /** Servers that couldn't be reached; their tools are simply absent from `tools`. */
  unavailable: Array<{ server: string; error: string }>;
  callTool(name: string, args: Record<string, unknown>): Promise<McpToolResult>;
}

function mcpUrl(server: string): URL {
  const port = process.env.PORT || process.env.CDS_PORT || "4004";
  return new URL(`http://localhost:${port}/mcp/${server}`);
}

interface XsuaaCredentials {
  url?: string;
  clientid?: string;
  clientsecret?: string;
}

let cachedToken: { value: string; expiresAt: number } | undefined;

/**
 * With XSUAA (deployed), a client-credentials token of the app's own XSUAA
 * instance - it carries the ChatAgent scope via the `authorities` in
 * xs-security.json. Locally (mocked auth) the dev user 'alice' (ChatAgent).
 */
async function authorization(): Promise<string> {
  const auth = cds.env.requires.auth as { kind?: string; credentials?: XsuaaCredentials } | undefined;
  if (auth?.kind !== "xsuaa") return `Basic ${Buffer.from("alice:").toString("base64")}`;

  if (cachedToken && cachedToken.expiresAt > Date.now() + 60_000) return `Bearer ${cachedToken.value}`;
  const { url, clientid, clientsecret } = auth.credentials ?? {};
  if (!url || !clientid || !clientsecret) throw new Error("XSUAA binding has no client secret - cannot get a token for the chat agent.");
  const res = await fetch(`${url}/oauth/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${clientid}:${clientsecret}`).toString("base64")}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({ grant_type: "client_credentials", response_type: "token" }),
  });
  if (!res.ok) throw new Error(`XSUAA token request failed: ${res.status} ${await res.text()}`);
  const body = (await res.json()) as { access_token: string; expires_in: number };
  cachedToken = { value: body.access_token, expiresAt: Date.now() + body.expires_in * 1000 };
  return `Bearer ${cachedToken.value}`;
}

async function connect(server: string): Promise<Client> {
  const c = new Client({ name: "invoice-ai-chat-agent", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(mcpUrl(server), {
    // Per request, since the hub (and this connection) is cached for the
    // process lifetime and an XSUAA token expires.
    fetch: async (url, init) => {
      const headers = new Headers(init?.headers);
      headers.set("Authorization", await authorization());
      return fetch(url, { ...init, headers });
    },
  });
  await c.connect(transport);
  return c;
}

async function buildHub(): Promise<McpHub> {
  const settled = await Promise.allSettled(
    MCP_SERVERS.map(async (server) => {
      const client = await connect(server);
      const { tools } = await client.listTools();
      return { server, client, tools };
    }),
  );

  const owner = new Map<string, Client>();
  const tools: McpTool[] = [];
  const instructions: Record<string, string> = {};
  const unavailable: McpHub["unavailable"] = [];

  settled.forEach((r, i) => {
    if (r.status === "rejected") {
      unavailable.push({ server: MCP_SERVERS[i], error: errMsg(r.reason) });
      return;
    }
    const { server, client, tools: serverTools } = r.value;
    const text = client.getInstructions?.();
    if (text) instructions[server] = text;
    for (const t of serverTools) {
      owner.set(t.name, client);
      tools.push(t);
    }
  });

  if (tools.length === 0) {
    throw new Error(unavailable.map((u) => `${u.server}: ${u.error}`).join("; ") || "no MCP tools available");
  }

  return {
    tools,
    instructions,
    unavailable,
    async callTool(name, args) {
      const client = owner.get(name);
      if (!client) return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
      return client.callTool({ name, arguments: args }) as Promise<McpToolResult>;
    },
  };
}

let hub: McpHub | undefined;
let connecting: Promise<McpHub> | undefined;

/** Lazily connect to every MCP server once and reuse the connections across chat requests. */
export async function getMcpHub(): Promise<McpHub> {
  if (hub) return hub;
  if (!connecting) {
    connecting = buildHub().then((h) => {
      // Only cache a complete hub; if a server was down, retry it on the next chat turn.
      if (h.unavailable.length === 0) hub = h;
      connecting = undefined;
      return h;
    }).catch((err) => {
      connecting = undefined; // allow retrying on the next call
      throw err;
    });
  }
  return connecting;
}

function errMsg(err: unknown): string {
  if (err && typeof err === "object" && "message" in err) return String((err as { message: unknown }).message);
  return String(err);
}

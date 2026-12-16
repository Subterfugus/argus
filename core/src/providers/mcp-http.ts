/**
 * Token-protected streamable-HTTP MCP endpoint on the loopback server (POST/GET/DELETE /mcp).
 * Used by the Codex provider: each Codex turn gets a fresh random bearer token that maps to that
 * turn's tool list and hooks, so tool calls route back into Argus' ToolRunner (autonomy, confirms,
 * UI events). Stateless transport: one Server instance per HTTP request.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolSpec } from "@jarvis/protocol";
import type { TurnHooks } from "./types.ts";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";

interface Binding {
  tools: ToolSpec[];
  hooks: TurnHooks;
  onCall?: () => void;
}

export class McpHttpEndpoint {
  private bindings = new Map<string, Binding>();

  constructor(private log: Logger) {}

  /** Register a turn; returns its bearer token. Call the returned dispose when the turn ends. */
  bind(b: Binding): { token: string; dispose: () => void } {
    const token = randomBytes(24).toString("base64url");
    this.bindings.set(token, b);
    return { token, dispose: () => this.bindings.delete(token) };
  }

  private lookup(req: IncomingMessage): Binding | undefined {
    const h = req.headers.authorization ?? "";
    const m = /^Bearer\s+(.+)$/i.exec(h);
    if (!m) return undefined;
    const given = Buffer.from(m[1].trim());
    for (const [tok, b] of this.bindings) {
      const t = Buffer.from(tok);
      if (t.length === given.length && timingSafeEqual(t, given)) return b;
    }
    return undefined;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const b = this.lookup(req);
    if (!b) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    const server = new Server({ name: "jarvis", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: b.tools.map((t) => ({ name: t.name, description: t.description, inputSchema: t.parameters as { type: "object"; properties?: Record<string, object> } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (r) => {
      b.onCall?.();
      const out = await b.hooks.exec(r.params.name, r.params.arguments ?? {});
      const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text: out.result.text }];
      for (const im of out.result.images ?? []) content.push({ type: "image", data: im.base64, mimeType: im.mime });
      return { content, isError: !out.ok };
    });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });
    try {
      await server.connect(transport);
      let body: unknown = undefined;
      if (req.method === "POST") {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const c of req) {
          size += (c as Buffer).length;
          if (size > 4 * 1024 * 1024) throw new Error("body too large");
          chunks.push(c as Buffer);
        }
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      }
      await transport.handleRequest(req, res, body);
    } catch (e) {
      this.log.warn("mcp request failed", { err: errMsg(e) });
      if (!res.headersSent) res.writeHead(500).end();
    }
  }
}

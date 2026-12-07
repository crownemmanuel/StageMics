#!/usr/bin/env node
// StageMics MCP server: lets an agent run the radio mics through the running Sound app.
//
//   agent ⇄ (stdio, MCP) ⇄ this server ⇄ (HTTP 127.0.0.1:1450/api) ⇄ Sound service ⇄ dLive
//
// Every tool goes through the service's one command handler (the same one the operator screen, the
// backstage page and OSC from LiveStage use). Run: node app/mcp.ts   (SOUND_HTTP_PORT to change port)
// The app also serves the same tools itself at http://127.0.0.1:1450/mcp (nothing to install): see http.ts.

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { SOUND_HTTP_PORT } from "../shared/soundProtocol.ts";
import { MCP_INSTRUCTIONS, SOUND_TOOLS, mcpCallTool, mcpToolList } from "./server/mcpTools.ts";

export { SOUND_TOOLS };

const PORT = Number(process.env.SOUND_HTTP_PORT) || SOUND_HTTP_PORT;
const BASE = `http://127.0.0.1:${PORT}`;
const NOT_RUNNING = `The StageMics app is not running on port ${PORT}. Start it with \`pnpm dev\` (or \`pnpm serve\`).`;

type Json = Record<string, unknown>;

async function api(command: string, args: Json): Promise<unknown> {
  let r: Response;
  try {
    r = await fetch(`${BASE}/api/cmd`, { method: "POST", headers: { "Content-Type": "application/json", "X-Sound-Source": "mcp" }, body: JSON.stringify({ cmd: command, args }), signal: AbortSignal.timeout(15000) });
  } catch {
    throw new Error(NOT_RUNNING);
  }
  const j = (await r.json()) as { ok: boolean; result?: unknown; error?: string };
  if (!j.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j.result;
}

const mcp = new Server(
  { name: "stagemics", version: "0.1.0" },
  {
    capabilities: { tools: {} },
    instructions: MCP_INSTRUCTIONS,
  },
);

mcp.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: mcpToolList() }));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => mcpCallTool(req.params.name, (req.params.arguments ?? {}) as Json, api));

await mcp.connect(new StdioServerTransport());
console.error(`[sound-mcp] ready: ${Object.keys(SOUND_TOOLS).length} tools → ${BASE}`);
process.stdin.on("close", () => process.exit(0));

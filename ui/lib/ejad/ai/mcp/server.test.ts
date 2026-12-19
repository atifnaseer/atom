import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { describe, expect, it } from "vitest";
import type { AgentAuth } from "@/lib/ejad/ai/mcp/auth";
import {
  createMcpServer,
  mcpToolSpecs,
  toCallToolResult,
} from "@/lib/ejad/ai/mcp/server";
import {
  CH1,
  CH2,
  createWorld,
  DEV1,
  leakedSecrets,
  OTHER_WS,
  USER,
  USER_TOKEN,
  WS,
} from "@/lib/ejad/ai/tools/fake-world.test-helper";
import { runTool } from "@/lib/ejad/ai/tools/runner";

function auth(scope: "read" | "commands"): AgentAuth {
  return {
    token: USER_TOKEN,
    entityId: USER,
    agent: {
      id: "0f1e2d3c-4b5a-4968-8776-655443322110",
      name: "Inspector",
      workspaceId: WS,
      scope,
      expiresAt: "2027-01-01T00:00:00Z",
      lastUsedAt: null,
      createdAt: "2026-12-13T00:00:00Z",
    },
  };
}

/** One JSON-RPC request through a fresh stateless server, as /api/mcp does. */
async function rpc(
  scope: "read" | "commands",
  world: ReturnType<typeof createWorld>,
  method: string,
  params: Record<string, unknown> = {},
) {
  const server = createMcpServer(auth(scope), (name, input, ctx) =>
    runTool(name, input, { ...ctx, token: world.ctx.token }, world.deps),
  );
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  const response = await transport.handleRequest(
    new Request("http://app.test/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    }),
  );
  await server.close();
  expect(response.status).toBe(200);
  return (await response.json()) as {
    result?: Record<string, unknown> & {
      tools?: { name: string; inputSchema: { properties?: object } }[];
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
    };
    error?: unknown;
  };
}

describe("MCP tool specs", () => {
  it("lists send_command only for read + commands tokens, without confirm", () => {
    const read = mcpToolSpecs("read").map((t) => t.name);
    expect(read).not.toContain("send_command");
    expect(read).toContain("get_latest_values");
    const send = mcpToolSpecs("commands").find(
      (t) => t.name === "send_command",
    );
    expect(send?.description).toMatch(/approval_url/);
    expect(send?.description).toMatch(/never sends by itself/);
    expect(Object.keys(send?.inputSchema.properties ?? {})).not.toContain(
      "confirm",
    );
  });

  it("errors come back as isError with the approval link", () => {
    const out = toCallToolResult({
      ok: false,
      error: { code: "CONFIRMATION_REQUIRED", message: "Nothing was sent." },
      confirmation: {
        id: "x",
        tool: "send_command",
        origin: "mcp",
        approved: false,
        expiresAt: "2026-12-13T00:05:00Z",
        summary: {},
        approvalUrl: "http://app.test/ai/requests/x",
      },
    });
    expect(out.isError).toBe(true);
    expect(out.structuredContent).toMatchObject({
      error: { code: "CONFIRMATION_REQUIRED" },
      approval_url: "http://app.test/ai/requests/x",
    });
  });
});

describe("AI-3 tools over MCP", () => {
  it("offers diagnose_device but not the chat-only or internal tools", () => {
    const names = mcpToolSpecs("commands").map((t) => t.name);
    expect(names).toContain("diagnose_device");
    expect(names).not.toContain("propose_dashboard");
    expect(names).not.toContain("connect_device");
    expect(names).not.toContain("set_channel_storage");
  });

  it("refuses an internal tool called by name", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    const out = await rpc("commands", world, "tools/call", {
      name: "connect_device",
      arguments: { device: DEV1, channel: CH1, type: "publish" },
    });
    expect(out.result?.isError).toBe(true);
    expect(out.result?.structuredContent).toMatchObject({
      error: { code: "UNKNOWN_TOOL" },
    });
    expect(world.deps.confirmations.list(USER, WS, Date.now())).toEqual([]);
  });
});

describe("MCP over Streamable HTTP", () => {
  it("initializes and lists tools", async () => {
    const world = createWorld({ role: "admin" });
    const init = await rpc("read", world, "initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(init.result).toMatchObject({
      serverInfo: { name: "ejad-iot" },
      capabilities: { tools: {} },
    });
    const list = await rpc("read", world, "tools/list");
    expect(list.result?.tools?.map((t) => t.name)).toContain("list_devices");
  });

  it("runs a read tool as the token's user and strips secrets", async () => {
    const world = createWorld({ role: "viewer" });
    const out = await rpc("read", world, "tools/call", {
      name: "get_latest_values",
      arguments: { channel: CH1 },
    });
    expect(out.result?.isError).toBeFalsy();
    expect(leakedSecrets(out)).toEqual([]);
    expect(world.audits.at(-1)).toMatchObject({
      tool: "get_latest_values",
      ok: true,
      agent: { name: "Inspector", scope: "read" },
    });
  });

  it("refuses another workspace and send_command on a read-only token", async () => {
    const world = createWorld({ role: "admin" });
    const other = await rpc("read", world, "tools/call", {
      name: "list_devices",
      arguments: { workspace_id: OTHER_WS },
    });
    expect(other.result?.structuredContent).toMatchObject({
      error: { code: "WORKSPACE_NOT_ALLOWED" },
    });
    const send = await rpc("read", world, "tools/call", {
      name: "send_command",
      arguments: {
        channel: CH2,
        device: DEV1,
        payload: [{ n: "x", vb: true }],
      },
    });
    expect(send.result?.structuredContent).toMatchObject({
      error: { code: "READ_ONLY_TOKEN" },
    });
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("send_command on a commands token returns CONFIRMATION_REQUIRED and sends nothing", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
    const out = await rpc("commands", world, "tools/call", {
      name: "send_command",
      arguments: {
        channel: CH2,
        device: DEV1,
        payload: [{ n: "valve", vb: true }],
        confirm: true,
      },
    });
    expect(out.result?.isError).toBe(true);
    expect(out.result?.structuredContent).toMatchObject({
      error: { code: "CONFIRMATION_REQUIRED" },
      confirmation: {
        summary: {
          device: { id: DEV1 },
          channel: { id: CH2 },
          payload: [{ n: "valve", vb: true }],
        },
      },
    });
    expect(String(out.result?.structuredContent?.approval_url)).toMatch(
      /\/ai\/requests\/[0-9a-f-]{36}$/,
    );
    expect(world.fetch).not.toHaveBeenCalled();
  });
});

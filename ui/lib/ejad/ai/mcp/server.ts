// The MCP server behind /api/mcp: the A1 tools, run as the AI agent token's
// owner with that token (Atom enforces the user's role and the token's
// one-workspace, read-only ceiling), through the A1 runner (limits, secret
// stripping, audit). It never calls an AI model.
//
// One server per HTTP request (stateless Streamable HTTP).

import "server-only";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { publicAppUrl } from "@/lib/ejad/ai/config";
import type { AgentAuth } from "@/lib/ejad/ai/mcp/auth";
import { agentToolNames, runAiTool, toolSpecs } from "@/lib/ejad/ai/tools";
import type {
  JsonSchema,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "@/lib/ejad/ai/tools/types";

export const MCP_SERVER_NAME = "ejad-iot";
export const MCP_SERVER_VERSION = "0.2.0";

const WORKSPACE_NOTE =
  "This token is limited to one workspace: leave workspace_id out (or pass that workspace's id).";

/** Agent-facing descriptions; the in-app chat keeps the A1 wording. */
const DESCRIPTIONS: Record<string, string> = {
  list_workspaces:
    "Returns the one workspace this token may use: its id, name, route, status and the user's role there (admin, operator or viewer). Call it first if you need the workspace id or the user's role.",
  list_devices:
    "Lists IoT devices in the workspace, newest first. Filter by group (name or id; child groups included unless include_child_groups is false), status or search text. Returns at most the row limit, with counts per status when cut short. Use get_device for one device's details.",
  get_device:
    "Details of one device by id or exact name: status, tags, metadata, groups and the channels it is connected to. Never returns device keys or secrets.",
  list_channels:
    "Lists channels (message topics) in the workspace with their route and whether messages are stored. Only stored channels have history for get_latest_values and query_messages.",
  list_groups:
    "Lists device groups in the workspace with their full path (for example Villa / Ground Floor / Kitchen). Use a group name or id as a filter in list_devices or list_silent_devices.",
  get_latest_values:
    "Latest stored value of each measurement on a channel (id, route or exact name), or of the named measurements only, with unit, time and the publishing device. Use this for the current state (temperature now, is the plug on).",
  query_messages:
    "Stored messages on a channel in a time range (at most 31 days; default the last 24 hours), optionally by measurement name and publishing device, optionally aggregated per interval (min, max, avg, sum, count). Large results come back summarised per measurement (count, min, max, avg, latest).",
  list_silent_devices:
    "Enabled devices that stored no message in the last N minutes on any storing channel; optionally within a group. Devices that only publish to channels without storage always look silent.",
  get_dashboard_list:
    "Lists the workspace's dashboards with their widget counts.",
  send_command:
    'Asks to publish a SenML command on a channel as a device (for example turn a plug on: payload [{"n":"relay","vb":true}]). It never sends by itself and you cannot confirm it: it returns CONFIRMATION_REQUIRED with the device, channel and payload, and an approval_url. Before calling, tell the user what you are about to request. After calling, show the user the device, channel and payload and give them the approval link: the user approves in Ejad (signed in, Operator or Admin role) and Ejad sends the command then, within 5 minutes. Do not repeat the call to make it happen; check the effect afterwards with get_latest_values. Only for tokens with the read + commands scope.',
};

/** The A1 tool specs, reworded for an external agent with a locked workspace. */
export function mcpToolSpecs(scope: AgentAuth["agent"]["scope"]): ToolSpec[] {
  const allowed = new Set(agentToolNames());
  return toolSpecs()
    .filter((spec) => allowed.has(spec.name))
    .filter((spec) => spec.name !== "send_command" || scope === "commands")
    .map((spec) => ({
      name: spec.name,
      description: DESCRIPTIONS[spec.name] ?? spec.description,
      inputSchema: agentSchema(spec.name, spec.inputSchema),
    }));
}

function agentSchema(name: string, schema: JsonSchema): JsonSchema {
  const properties = {
    ...((schema.properties as Record<string, JsonSchema>) ?? {}),
  };
  if (properties.workspace_id)
    properties.workspace_id = {
      ...properties.workspace_id,
      description: WORKSPACE_NOTE,
    };
  // Only the user approves an agent's command, in the app.
  if (name === "send_command") delete properties.confirm;
  const required = Array.isArray(schema.required)
    ? (schema.required as string[]).filter((key) => key in properties)
    : undefined;
  return {
    ...schema,
    properties,
    ...(required ? { required } : {}),
  };
}

/** A tool result as MCP content: JSON text plus structured content. */
export function toCallToolResult(result: ToolResult): CallToolResult {
  if (result.ok) {
    const structured =
      result.data &&
      typeof result.data === "object" &&
      !Array.isArray(result.data)
        ? (result.data as Record<string, unknown>)
        : { result: result.data };
    return {
      content: [{ type: "text", text: JSON.stringify(result.data ?? null) }],
      structuredContent: structured,
    };
  }
  const body: Record<string, unknown> = { error: result.error };
  if (result.confirmation) {
    const { approvalUrl, ...confirmation } = result.confirmation;
    body.confirmation = confirmation;
    if (approvalUrl) body.approval_url = approvalUrl;
  }
  return {
    content: [{ type: "text", text: JSON.stringify(body) }],
    structuredContent: body,
    isError: true,
  };
}

export function approvalUrl(confirmationId: string): string {
  return `${publicAppUrl()}/ai/requests/${confirmationId}`;
}

export function agentToolContext(
  auth: AgentAuth,
  signal?: AbortSignal,
): ToolContext {
  return {
    token: auth.token,
    entityId: auth.entityId,
    workspaceId: auth.agent.workspaceId,
    tokenScope: auth.agent.scope === "commands" ? "write" : "read",
    agent: {
      credentialId: auth.agent.id,
      name: auth.agent.name,
      scope: auth.agent.scope,
      approvalUrl,
    },
    signal,
  };
}

export type RunTool = (
  name: string,
  input: unknown,
  ctx: ToolContext,
) => Promise<ToolResult>;

export function createMcpServer(
  auth: AgentAuth,
  run: RunTool = runAiTool,
): Server {
  const server = new Server(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Ejad IoT platform tools for one workspace. Read devices, channels, groups, dashboards and stored sensor messages. Tools never return device keys or tokens. send_command (read + commands tokens only) never sends by itself: the user approves each command in Ejad through the approval link it returns.",
    },
  );
  const specs = mcpToolSpecs(auth.agent.scope);
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: specs.map(
      (spec): Tool => ({
        name: spec.name,
        description: spec.description,
        inputSchema: spec.inputSchema as Tool["inputSchema"],
        annotations: {
          readOnlyHint: spec.name !== "send_command",
          openWorldHint: false,
        },
      }),
    ),
  }));
  const listed = new Set(specs.map((spec) => spec.name));
  server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    // Only the listed tools: internal and chat-only ones are not for agents
    // (send_command stays callable, so a read-only token gets its refusal).
    const name = request.params.name;
    const result = await run(
      listed.has(name) || name === "send_command" ? name : "unknown_tool",
      request.params.arguments ?? {},
      agentToolContext(auth, extra.signal),
    );
    return toCallToolResult(result);
  });
  return server;
}

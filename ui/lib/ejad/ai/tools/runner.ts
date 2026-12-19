// Runs one AI tool call for a user. Every call, whatever the tool:
//   1. checks the input against the tool's schema;
//   2. loads the user's access in the workspace (Atom's PDP, with the
//      user's token) and requires the tool's ability;
//   3. for write tools: requires a "write" token scope, confirm: true, and
//      an audit record of the attempt (refused when nothing can be audited);
//      calls from an external agent (ctx.agent, /api/mcp) never send: they
//      record a request that the user approves, and the app sends, in the
//      user's own session;
//   4. runs the handler, strips secrets from the result or error;
//   5. audits the outcome (Atom, else the server log). For reads an audit
//      failure never fails the call.

import { z } from "zod";
import {
  ABILITY_DENIED,
  loadAccessWith,
  type WorkspaceAccess,
} from "@/lib/ejad/access";
import { sendCommand } from "@/lib/ejad/ai/tools/command-tool";
import { confirmationView } from "@/lib/ejad/ai/tools/confirmations";
import { listConnections } from "@/lib/ejad/ai/tools/connection-tools";
import { proposeDashboard } from "@/lib/ejad/ai/tools/dashboard-tool";
import { diagnoseDevice } from "@/lib/ejad/ai/tools/diagnose-tool";
import {
  connectDevice,
  setChannelStorage,
} from "@/lib/ejad/ai/tools/fix-tools";
import {
  getDashboardList,
  getDevice,
  listChannels,
  listDevices,
  listGroups,
  listWorkspaces,
} from "@/lib/ejad/ai/tools/inventory-tools";
import {
  getLatestValues,
  listMeasurements,
  listSilentDevices,
  queryMessages,
} from "@/lib/ejad/ai/tools/message-tools";
import { redactText, sanitize } from "@/lib/ejad/ai/tools/sanitize";
import {
  type JsonSchema,
  type PreparedAction,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolDeps,
  ToolError,
  type ToolResult,
  type ToolSpec,
} from "@/lib/ejad/ai/tools/types";
import { isUuid } from "@/lib/ejad/messages";
import { ReaderError } from "@/lib/ejad/reader-server";
import { AtomGraphqlError } from "@/lib/graphql/client";

// biome-ignore lint/suspicious/noExplicitAny: a registry of differently typed tools
export const AI_TOOLS: ToolDefinition<any>[] = [
  listWorkspaces,
  listDevices,
  getDevice,
  listChannels,
  listGroups,
  listConnections,
  listMeasurements,
  getLatestValues,
  queryMessages,
  listSilentDevices,
  getDashboardList,
  proposeDashboard,
  diagnoseDevice,
  sendCommand,
  connectDevice,
  setChannelStorage,
];

const BY_NAME = new Map(AI_TOOLS.map((tool) => [tool.name, tool]));

/** Largest result handed back to the model. */
export const MAX_RESULT_BYTES = 64 * 1024;

export function toolSchema(tool: ToolDefinition<unknown>): JsonSchema {
  const { $schema: _drop, ...schema } = z.toJSONSchema(tool.input, {
    io: "input",
    unrepresentable: "any",
  }) as JsonSchema;
  return schema;
}

/**
 * Name, description and JSON input schema of every tool the model may call
 * (internal tools, such as the fix proposals, are left out).
 */
export function toolSpecs(): ToolSpec[] {
  return AI_TOOLS.filter((tool) => !tool.internal).map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: toolSchema(tool),
  }));
}

function issuesMessage(error: z.ZodError): string {
  return error.issues
    .slice(0, 3)
    .map((issue) =>
      issue.path.length
        ? `${issue.path.join(".")}: ${issue.message}`
        : issue.message,
    )
    .join("; ");
}

/** A failure as code + plain message; never an unknown error's text. */
export function describeError(error: unknown): {
  code: string;
  message: string;
} {
  if (error instanceof ToolError)
    return { code: error.code, message: error.message };
  if (error instanceof AtomGraphqlError) {
    const code = error.errors[0]?.extensions?.code;
    return {
      code:
        typeof code === "string" && /^[A-Z][A-Z0-9_]*$/.test(code)
          ? code
          : "ATOM_ERROR",
      message: error.message,
    };
  }
  if (error instanceof ReaderError)
    return {
      code:
        error.status === 403
          ? "FORBIDDEN"
          : error.status === 404
            ? "NOT_FOUND"
            : error.status === 400
              ? "BAD_REQUEST"
              : "READER_ERROR",
      message: error.message,
    };
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  )
    return {
      code: "ABORTED",
      message: "The request was cancelled or timed out.",
    };
  return { code: "INTERNAL", message: "The tool failed unexpectedly." };
}

/** UUIDs among an input's top-level text fields (targets before lookup). */
function inputTargets(input: Record<string, unknown>): string[] {
  return Object.entries(input)
    .filter(
      ([key, value]) =>
        key !== "workspace_id" && typeof value === "string" && isUuid(value),
    )
    .map(([, value]) => value as string);
}

/**
 * An agent token sees one workspace; Atom's ceiling already limits the
 * listing, and this keeps the answer to that workspace whatever Atom lists.
 */
function onlyAgentWorkspace(
  toolName: string,
  data: unknown,
  workspaceId: string | null,
): unknown {
  if (toolName !== "list_workspaces" || !data || typeof data !== "object")
    return data;
  const { workspaces } = data as { workspaces?: { id: string }[] };
  if (!Array.isArray(workspaces)) return data;
  const kept = workspaces.filter((w) => w.id === workspaceId);
  return { total: kept.length, truncated: false, workspaces: kept };
}

export async function runTool(
  name: string,
  rawInput: unknown,
  ctx: ToolContext,
  deps: ToolDeps,
): Promise<ToolResult> {
  const tool = BY_NAME.get(name);
  const targets = new Set<string>();
  let workspaceId: string | null = ctx.workspaceId;
  const known = [ctx.token];

  const audit = (tool: string, ok: boolean, errorCode: string | null) =>
    deps
      .audit({
        userId: ctx.entityId,
        tool,
        workspaceId,
        targetIds: [...targets],
        ok,
        errorCode,
        ...(ctx.agent
          ? { agent: { name: ctx.agent.name, scope: ctx.agent.scope } }
          : {}),
      })
      .catch(() => "none" as const);

  const fail = async (code: string, message: string): Promise<ToolResult> => {
    await audit(tool?.name ?? "unknown_tool", false, code);
    return { ok: false, error: { code, message: redactText(message, known) } };
  };

  /**
   * An external agent's write request: checked and recorded, never sent.
   * The user approves it in the app, which sends it with their session.
   */
  const askInApp = async (
    toolName: string,
    input: Record<string, unknown>,
    workspaceId: string,
    prepared: PreparedAction,
    agent: NonNullable<ToolContext["agent"]>,
  ): Promise<ToolResult> => {
    if (agent.scope !== "commands" || ctx.tokenScope !== "write")
      return fail(
        "READ_ONLY_TOKEN",
        "This AI agent token is read-only; it cannot send commands. The user can create a read + commands token in Ejad under AI agents.",
      );
    const { confirm: _ignored, ...request } = input;
    const pending = deps.confirmations.request(
      {
        userId: ctx.entityId,
        workspaceId,
        tool: toolName,
        fingerprint: prepared.fingerprint,
      },
      {
        summary: sanitize(prepared.summary, known) as Record<string, unknown>,
        targetIds: [...targets],
        origin: "mcp",
        request: { ...(prepared.input ?? request), workspace_id: workspaceId },
      },
      deps.now(),
    );
    await audit(toolName, false, "CONFIRMATION_REQUIRED");
    return {
      ok: false,
      error: {
        code: "CONFIRMATION_REQUIRED",
        message:
          "Nothing was sent. Show the user the device, channel and payload below and give them the approval link. Only the user can approve, in Ejad; the command is sent when they approve, within 5 minutes. Do not call send_command again for this command; check the result with get_latest_values afterwards.",
      },
      confirmation: {
        ...confirmationView(pending),
        approvalUrl: agent.approvalUrl(pending.id),
      },
    };
  };

  if (!tool)
    return fail(
      "UNKNOWN_TOOL",
      `There is no tool named ${JSON.stringify(name.slice(0, 64))}.`,
    );

  const parsed = tool.input.safeParse(rawInput ?? {});
  if (!parsed.success) return fail("BAD_REQUEST", issuesMessage(parsed.error));
  const input = parsed.data as Record<string, unknown>;
  for (const id of inputTargets(input)) targets.add(id);
  if (typeof input.workspace_id === "string") {
    // An agent token belongs to one workspace; it cannot name another.
    if (ctx.agent && input.workspace_id !== ctx.workspaceId)
      return fail(
        "WORKSPACE_NOT_ALLOWED",
        "This AI agent token is limited to one workspace; omit workspace_id or use that workspace's id.",
      );
    if (ctx.lockWorkspace && input.workspace_id !== ctx.workspaceId)
      return fail(
        "WORKSPACE_NOT_ALLOWED",
        "The assistant works in the selected workspace only; omit workspace_id.",
      );
    workspaceId = input.workspace_id;
  }

  let access: WorkspaceAccess | null = null;
  if (tool.ability) {
    if (!workspaceId)
      return fail(
        "NO_WORKSPACE",
        "No workspace is selected. Ask the user to pick one, or pass workspace_id.",
      );
    try {
      access = await loadAccessWith(deps.gql, ctx.entityId, workspaceId);
    } catch (error) {
      const { code, message } = describeError(error);
      return fail(code, message);
    }
    // Write tools resolve their targets first (below), so that a member
    // without the write role is refused with the target ids on the row.
    const gate = tool.write ? "view" : tool.ability;
    if (!access.can[gate]) return fail("FORBIDDEN", ABILITY_DENIED[gate]);
  }

  const call: ToolCall = { ctx, deps, workspaceId, access, targets };
  let prepared: PreparedAction | undefined;
  if (tool.write) {
    if (!tool.prepare || !workspaceId || !access)
      return fail("INTERNAL", "This write tool cannot run.");
    try {
      prepared = await tool.prepare(input, call);
    } catch (error) {
      const { code, message } = describeError(error);
      return fail(code, message);
    }
    if (ctx.agent)
      return askInApp(tool.name, input, workspaceId, prepared, ctx.agent);
    if (tool.ability && !access.can[tool.ability])
      return fail("FORBIDDEN", ABILITY_DENIED[tool.ability]);
    if (ctx.tokenScope !== "write")
      return fail(
        "READ_ONLY_TOKEN",
        "This assistant session is read-only; it cannot send commands.",
      );

    // Only the user approves, in the app; the model's confirm: true alone
    // is never enough.
    const key = {
      userId: ctx.entityId,
      workspaceId,
      tool: tool.name,
      fingerprint: prepared.fingerprint,
    };
    const now = deps.now();
    const origin = ctx.confirmationOrigin ?? "chat";
    const { confirm: _confirm, ...request } = input;
    const pending = deps.confirmations.request(
      key,
      {
        summary: sanitize(prepared.summary, known) as Record<string, unknown>,
        targetIds: [...targets],
        origin,
        // What the app sends once the user approves (chat: the /send route).
        request: { ...(prepared.input ?? request), workspace_id: workspaceId },
      },
      now,
    );
    if (input.confirm !== true || !pending.approved) {
      await audit(tool.name, false, "CONFIRMATION_REQUIRED");
      return {
        ok: false,
        error: {
          code: "CONFIRMATION_REQUIRED",
          message:
            "Nothing was sent. Ask the user to confirm: device, channel, payload (see confirmation). The user confirms in the app, then call again with the same values and confirm: true.",
        },
        confirmation: confirmationView(pending),
      };
    }

    const gate = await audit(`${tool.name}_request`, true, null);
    if (gate === "none")
      return fail(
        "AUDIT_UNAVAILABLE",
        "The command was not sent because it could not be audited.",
      );
    // Used once, before sending, so a retry cannot send it twice.
    if (!deps.confirmations.consume(key, deps.now(), origin))
      return fail(
        "CONFIRMATION_REQUIRED",
        "The confirmation expired or was already used; ask the user to confirm again.",
      );
  }

  let data: unknown;
  try {
    data = sanitize(await tool.handler(input, call, prepared), known);
    if (ctx.agent || ctx.lockWorkspace)
      data = onlyAgentWorkspace(tool.name, data, ctx.workspaceId);
  } catch (error) {
    const { code, message } = describeError(error);
    return fail(code, message);
  }
  if (JSON.stringify(data ?? null).length > MAX_RESULT_BYTES)
    return fail(
      "RESULT_TOO_LARGE",
      "The result is too large; narrow the filters or lower the limit.",
    );

  await audit(tool.name, true, null);
  return { ok: true, data };
}

/** Tools an external agent (MCP) may see: no internal or chat-only ones. */
export function agentToolNames(): string[] {
  return AI_TOOLS.filter((tool) => !tool.internal && !tool.chatOnly).map(
    (tool) => tool.name,
  );
}

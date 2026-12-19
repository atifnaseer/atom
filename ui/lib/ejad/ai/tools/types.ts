// Shared types of the AI tools layer.

import type { z } from "zod";
import type { Ability, WorkspaceAccess } from "@/lib/ejad/access";
import type { AgentScope } from "@/lib/ejad/ai/agent-tokens";
import type { AuditSink } from "@/lib/ejad/ai/tools/audit";
import type { ConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
import type { DraftStore } from "@/lib/ejad/ai/tools/drafts";
import type { MessagesPage } from "@/lib/ejad/messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";

/**
 * What the token behind this chat may do. Write tools (send_command) run
 * only with "write"; anything else, including a missing value, is read-only.
 */
export type TokenScope = "read" | "write";

/** Who the tools act for. Every Atom and reader call uses `token`. */
export type ToolContext = {
  /** The signed-in user's Atom token. Never logged or returned. */
  token: string;
  /** The user's Atom entity id (the audit actor). */
  entityId: string;
  /** The selected workspace, used when a tool call names none. */
  workspaceId: string | null;
  tokenScope: TokenScope;
  /**
   * Set for calls from an external AI agent (/api/mcp) with an AI agent
   * token. The workspace is then locked to `workspaceId`, and write tools
   * never send: they only ask, and the user approves and sends in the app.
   */
  agent?: AgentCallContext;
  /**
   * Only the app's approval of an MCP request sets this: the call then
   * uses the user's approved "mcp" confirmation instead of a chat one.
   */
  confirmationOrigin?: "mcp";
  /**
   * The in-app assistant: message tools also return `presentation` (a
   * per-measurement summary and chart series) for the browser. The chat
   * removes the series before the model sees the result.
   */
  presentation?: boolean;
  /**
   * Keep every call to `workspaceId` (the in-app chat works on the selected
   * workspace only). AI agent calls are always locked.
   */
  lockWorkspace?: boolean;
  signal?: AbortSignal;
};

/** The AI agent token behind an MCP call (never the token itself). */
export type AgentCallContext = {
  credentialId: string;
  name: string;
  scope: AgentScope;
  /** Absolute URL of the app page where the user approves a request. */
  approvalUrl: (confirmationId: string) => string;
};

export type ReadMessagesFn = (args: {
  workspaceId: string;
  channelId: string;
  params: URLSearchParams;
  signal?: AbortSignal;
}) => Promise<MessagesPage>;

export type FetchFn = (input: string, init: RequestInit) => Promise<Response>;

/** Everything a tool reaches outside itself; tests replace any of it. */
export type ToolDeps = {
  gql: GraphqlFn;
  /** Pending write confirmations; only the user's session may approve. */
  confirmations: ConfirmationStore;
  readMessages: ReadMessagesFn;
  audit: AuditSink;
  now: () => number;
  maxRows: number;
  httpUrl: string;
  fetch?: FetchFn;
  /** Dashboard drafts (propose_dashboard); in-app chat only. */
  drafts?: DraftStore;
  /**
   * Channel ids the ejad-store service is storing now (its status
   * endpoint), or null when it does not answer.
   */
  storeStatus?: () => Promise<string[] | null>;
};

/** A tool's own failure, with a short code for the audit row. */
export class ToolError extends Error {
  code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ToolError";
    this.code = code;
  }
}

/** What a handler sees for one call. */
export type ToolCall = {
  ctx: ToolContext;
  deps: ToolDeps;
  /** Null only for tools without a workspace (`ability: null`). */
  workspaceId: string | null;
  access: WorkspaceAccess | null;
  /** Ids the call touched; the handler adds them for the audit row. */
  targets: Set<string>;
};

export type JsonSchema = Record<string, unknown>;

export type ToolDefinition<I = unknown> = {
  name: string;
  description: string;
  input: z.ZodType<I>;
  /** Workspace ability the call needs, or null for no workspace. */
  ability: Ability | null;
  /** Changes something outside Ejad's reads (needs a "write" token). */
  write?: boolean;
  /**
   * Never offered to the model or to MCP agents: only the app calls it
   * (diagnose_device's fix proposals).
   */
  internal?: boolean;
  /** Offered to the in-app assistant only, not to MCP agents. */
  chatOnly?: boolean;
  /**
   * Write tools: resolves targets (adding their ids to call.targets) and
   * describes the exact action, before any audit row or confirmation.
   */
  prepare?: (input: I, call: ToolCall) => Promise<PreparedAction>;
  handler: (
    input: I,
    call: ToolCall,
    prepared?: PreparedAction,
  ) => Promise<unknown>;
};

/** A write action, resolved and described, waiting for the user. */
export type PreparedAction = {
  /** What the user is asked to confirm (names, ids, payload). */
  summary: Record<string, unknown>;
  /** Identifies the exact action: same targets and payload, same value. */
  fingerprint: string;
  /** Whatever the handler needs from the preparation. */
  state: unknown;
  /**
   * The input to replay when the user approves (resolved ids), in place of
   * the call's own input.
   */
  input?: Record<string, unknown>;
};

/** A pending confirmation as the model and the app see it. */
export type ConfirmationView = {
  id: string;
  tool: string;
  /** "mcp": an external agent asked; approving in the app also sends. */
  origin: "chat" | "mcp";
  approved: boolean;
  expiresAt: string;
  summary: Record<string, unknown>;
  /** MCP requests: where the user approves (send this link to the user). */
  approvalUrl?: string;
};

export type ToolResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: { code: string; message: string };
      /** With CONFIRMATION_REQUIRED: what the user must confirm in the app. */
      confirmation?: ConfirmationView;
    };

/** The model-facing description of one tool. */
export type ToolSpec = {
  name: string;
  description: string;
  inputSchema: JsonSchema;
};

// Shared types of the AI tools layer.

import type { z } from "zod";
import type { Ability, WorkspaceAccess } from "@/lib/ejad/access";
import type { AuditSink } from "@/lib/ejad/ai/tools/audit";
import type { ConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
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
  signal?: AbortSignal;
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
};

/** A pending confirmation as the model and the app see it. */
export type ConfirmationView = {
  id: string;
  tool: string;
  approved: boolean;
  expiresAt: string;
  summary: Record<string, unknown>;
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

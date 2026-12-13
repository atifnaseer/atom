// Audit of AI tool calls. Each call becomes one `ai.tool_call` row in Atom's
// audit log (the recordAiToolCall mutation, written as the user, next to
// Atom's own rows such as `credential.reveal`). If Atom refuses or cannot be
// reached, the same record goes to the server log as one JSON line.
//
// A record holds the user, tool, workspace, target ids, ok and a short error
// code. Never inputs, outputs, messages, values or secrets.

import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { AtomGraphqlError } from "@/lib/graphql/client";

export const AI_TOOL_CALL_EVENT = "ai.tool_call";
/** Atom's recordAiToolCall limits. */
export const AUDIT_MAX_TARGETS = 20;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const RECORD_AI_TOOL_CALL_MUTATION = `
  mutation EjadRecordAiToolCall($input: RecordAiToolCallInput!) {
    recordAiToolCall(input: $input)
  }
`;

export type AuditRecord = {
  userId: string;
  tool: string;
  workspaceId: string | null;
  targetIds: string[];
  ok: boolean;
  errorCode: string | null;
  /** MCP calls: the AI agent token's name and scope (never the token). */
  agent?: { name: string; scope: "read" | "commands" };
  /**
   * In-app assistant questions (tool "assistant_question"): how many tool
   * calls and model tokens the question used. Never its text or answer.
   */
  question?: { toolCalls: number; tokens: number };
};

/** The tool name of the assistant's per-question row. */
export const ASSISTANT_QUESTION_TOOL = "assistant_question";
const MAX_TOOL_CALL_COUNT = 100;
const MAX_TOKEN_COUNT = 10_000_000;

function count(value: number, max: number) {
  return Number.isFinite(value)
    ? Math.min(max, Math.max(0, Math.round(value)))
    : 0;
}

function questionFields(record: AuditRecord) {
  if (!record.question || record.tool !== ASSISTANT_QUESTION_TOOL) return {};
  return {
    source: "chat",
    toolCallCount: count(record.question.toolCalls, MAX_TOOL_CALL_COUNT),
    tokenCount: count(record.question.tokens, MAX_TOKEN_COUNT),
  };
}

/** Where the record ended up: Atom, the server log, or nowhere. */
export type AuditOutcome = "atom" | "log" | "none";

export type AuditSink = (record: AuditRecord) => Promise<AuditOutcome>;

/** Keeps only what Atom accepts, so a bad field cannot drop the row. */
export function auditFields(record: AuditRecord) {
  const targetIds = [
    ...new Set(record.targetIds.filter((id) => UUID.test(id))),
  ].slice(0, AUDIT_MAX_TARGETS);
  const tool = TOOL_NAME.test(record.tool) ? record.tool : "unknown_tool";
  const errorCode = record.ok
    ? null
    : record.errorCode && ERROR_CODE.test(record.errorCode)
      ? record.errorCode
      : "ERROR";
  return { tool, targetIds, errorCode };
}

const TOKEN_NAME_MAX = 64;

/** A token name Atom accepts: printable, at most 64 characters. */
function tokenName(name: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strips control characters
  const clean = name.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
  return [...(clean || "unnamed")].slice(0, TOKEN_NAME_MAX).join("");
}

function agentFields(record: AuditRecord) {
  if (!record.agent) return {};
  return {
    source: "mcp",
    tokenName: tokenName(record.agent.name),
    tokenScope: record.agent.scope,
  };
}

function atomRefusal(error: unknown): string {
  if (error instanceof AtomGraphqlError) {
    const code = error.errors[0]?.extensions?.code;
    return typeof code === "string" && ERROR_CODE.test(code)
      ? code
      : "ATOM_ERROR";
  }
  return "ATOM_UNREACHABLE";
}

/**
 * The audit sink: Atom first (as the user, via `gql`), then `log`. Never
 * throws; the outcome says where the record went.
 */
export function createAuditSink(
  gql: GraphqlFn,
  log: (line: string) => void = (line) => console.info(line),
): AuditSink {
  return async (record) => {
    const { tool, targetIds, errorCode } = auditFields(record);
    let atomError = "NO_WORKSPACE";
    if (record.workspaceId && UUID.test(record.workspaceId)) {
      try {
        const { recordAiToolCall } = await gql<{ recordAiToolCall: boolean }>({
          query: RECORD_AI_TOOL_CALL_MUTATION,
          variables: {
            input: {
              tenantId: record.workspaceId,
              tool,
              targetIds,
              ok: record.ok,
              ...(errorCode ? { errorCode } : {}),
              ...agentFields(record),
              ...questionFields(record),
            },
          },
        });
        if (recordAiToolCall === true) return "atom";
        atomError = "ATOM_NOT_STORED";
      } catch (error) {
        atomError = atomRefusal(error);
      }
    }
    try {
      log(
        JSON.stringify({
          event: AI_TOOL_CALL_EVENT,
          at: new Date().toISOString(),
          user: record.userId,
          tool,
          workspace: record.workspaceId,
          targets: targetIds,
          ok: record.ok,
          error_code: errorCode,
          ...(record.question && tool === ASSISTANT_QUESTION_TOOL
            ? {
                event_kind: "ai.assistant_question",
                tool_calls: count(
                  record.question.toolCalls,
                  MAX_TOOL_CALL_COUNT,
                ),
                tokens: count(record.question.tokens, MAX_TOKEN_COUNT),
              }
            : {}),
          ...(record.agent
            ? {
                source: "mcp",
                token_name: tokenName(record.agent.name),
                token_scope: record.agent.scope,
              }
            : {}),
          atom_audit: atomError,
        }),
      );
      return "log";
    } catch {
      return "none";
    }
  };
}

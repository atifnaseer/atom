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
};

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
          atom_audit: atomError,
        }),
      );
      return "log";
    } catch {
      return "none";
    }
  };
}

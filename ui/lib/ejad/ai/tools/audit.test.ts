import { describe, expect, it, vi } from "vitest";
import {
  type AuditRecord,
  auditFields,
  createAuditSink,
  RECORD_AI_TOOL_CALL_MUTATION,
} from "@/lib/ejad/ai/tools/audit";
import { AtomGraphqlError } from "@/lib/graphql/client";

const WS = "dcb2b6e0-ec6a-4d46-b384-363918e729d4";
const DEV = "63250f6a-31e7-46ed-bf2d-1ccebb863429";

const RECORD: AuditRecord = {
  userId: "u1",
  tool: "get_device",
  workspaceId: WS,
  targetIds: [DEV],
  ok: true,
  errorCode: null,
};

describe("auditFields", () => {
  it("keeps only what Atom accepts", () => {
    expect(
      auditFields({
        ...RECORD,
        tool: "Bad Tool",
        targetIds: [DEV, DEV, "not-an-id", ...Array(30).fill(WS)],
        ok: false,
        errorCode: "the key abc was rejected",
      }),
    ).toEqual({
      tool: "unknown_tool",
      targetIds: [DEV, WS],
      errorCode: "ERROR",
    });
    expect(auditFields(RECORD).errorCode).toBeNull();
  });
});

describe("createAuditSink", () => {
  it("writes to Atom as the user and does not log", async () => {
    const gql = vi.fn().mockResolvedValue({ recordAiToolCall: true });
    const log = vi.fn();
    expect(await createAuditSink(gql, log)(RECORD)).toBe("atom");
    expect(gql).toHaveBeenCalledWith({
      query: RECORD_AI_TOOL_CALL_MUTATION,
      variables: {
        input: { tenantId: WS, tool: "get_device", targetIds: [DEV], ok: true },
      },
    });
    expect(log).not.toHaveBeenCalled();
  });

  it("falls back to one JSON log line with Atom's refusal code", async () => {
    const gql = vi.fn().mockRejectedValue(
      new AtomGraphqlError([
        {
          message: "slow down",
          extensions: { code: "RATE_LIMITED" },
        } as never,
      ]),
    );
    const log = vi.fn();
    expect(
      await createAuditSink(
        gql,
        log,
      )({ ...RECORD, ok: false, errorCode: "FORBIDDEN" }),
    ).toBe("log");
    expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({
      event: "ai.tool_call",
      user: "u1",
      tool: "get_device",
      workspace: WS,
      targets: [DEV],
      ok: false,
      error_code: "FORBIDDEN",
      atom_audit: "RATE_LIMITED",
    });
  });

  it("logs without asking Atom when there is no workspace", async () => {
    const gql = vi.fn();
    const log = vi.fn();
    expect(
      await createAuditSink(
        gql,
        log,
      )({ ...RECORD, tool: "list_workspaces", workspaceId: null }),
    ).toBe("log");
    expect(gql).not.toHaveBeenCalled();
    expect(JSON.parse(log.mock.calls[0][0]).atom_audit).toBe("NO_WORKSPACE");
  });

  it("reports none when both paths fail, without throwing", async () => {
    const gql = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const sink = createAuditSink(gql, () => {
      throw new Error("stdout closed");
    });
    expect(await sink(RECORD)).toBe("none");
  });
});

import { describe, expect, it } from "vitest";
import {
  CONFIRMATION_TTL_MS,
  confirmationView,
  createConfirmationStore,
  MAX_PENDING_PER_USER,
} from "@/lib/ejad/ai/tools/confirmations";

const U1 = "00000000-0000-0000-0000-000000000001";
const U2 = "00000000-0000-0000-0000-000000000002";
const WS = "00000000-0000-0000-0000-0000000000aa";
const WS2 = "00000000-0000-0000-0000-0000000000bb";
const T = 1_000_000;
const KEY = {
  userId: U1,
  workspaceId: WS,
  tool: "send_command",
  fingerprint: "f1",
};
const DETAILS = { summary: { payload: [] }, targetIds: ["a"] };

function store() {
  let n = 0;
  return createConfirmationStore(() => `id-${++n}`);
}

describe("confirmation store", () => {
  it("starts unapproved and reuses the pending entry for the same action", () => {
    const s = store();
    const a = s.request(KEY, DETAILS, T);
    expect(a.approved).toBe(false);
    expect(s.request(KEY, DETAILS, T + 1).id).toBe(a.id);
    expect(s.request({ ...KEY, fingerprint: "f2" }, DETAILS, T).id).not.toBe(
      a.id,
    );
  });

  it("cannot be consumed before approval", () => {
    const s = store();
    s.request(KEY, DETAILS, T);
    expect(s.consume(KEY, T)).toBe(false);
  });

  it("approves only for its own user and workspace, then consumes once", () => {
    const s = store();
    const { id } = s.request(KEY, DETAILS, T);
    expect(s.approve(id, U2, WS, T)).toBeNull();
    expect(s.approve(id, U1, WS2, T)).toBeNull();
    expect(s.get(id, U2, WS, T)).toBeNull();
    expect(s.approve(id, U1, WS, T)?.approved).toBe(true);
    expect(s.consume({ ...KEY, fingerprint: "other" }, T)).toBe(false);
    expect(s.consume({ ...KEY, userId: U2 }, T)).toBe(false);
    expect(s.consume(KEY, T)).toBe(true);
    expect(s.consume(KEY, T)).toBe(false);
  });

  it("expires entries", () => {
    const s = store();
    const { id } = s.request(KEY, DETAILS, T);
    s.approve(id, U1, WS, T);
    expect(s.consume(KEY, T + CONFIRMATION_TTL_MS)).toBe(false);
    expect(s.get(id, U1, WS, T + CONFIRMATION_TTL_MS)).toBeNull();
  });

  it("decline removes the entry", () => {
    const s = store();
    const { id } = s.request(KEY, DETAILS, T);
    expect(s.decline(id, U2, WS, T)).toBeNull();
    expect(s.decline(id, U1, WS, T)?.id).toBe(id);
    expect(s.approve(id, U1, WS, T)).toBeNull();
  });

  it("keeps at most MAX_PENDING_PER_USER per user", () => {
    const s = store();
    const ids = Array.from(
      { length: MAX_PENDING_PER_USER + 1 },
      (_, i) => s.request({ ...KEY, fingerprint: `f${i}` }, DETAILS, T + i).id,
    );
    expect(s.get(ids[0], U1, WS, T + 20)).toBeNull();
    expect(s.get(ids[ids.length - 1], U1, WS, T + 20)).not.toBeNull();
  });

  it("views carry no user or fingerprint", () => {
    const view = confirmationView(store().request(KEY, DETAILS, T));
    expect(Object.keys(view).sort()).toEqual(
      ["approved", "expiresAt", "id", "origin", "summary", "tool"].sort(),
    );
  });

  it("keeps chat and MCP requests apart, and getOwn finds only the user's own", () => {
    const s = store();
    const chat = s.request(KEY, DETAILS, T);
    const mcp = s.request(
      KEY,
      { ...DETAILS, origin: "mcp", request: { channel: "c" } },
      T,
    );
    expect(mcp.id).not.toBe(chat.id);
    expect(mcp.origin).toBe("mcp");
    expect(mcp.request).toEqual({ channel: "c" });
    s.approve(mcp.id, U1, WS, T);
    expect(s.consume(KEY, T)).toBe(false);
    expect(s.consume(KEY, T, "mcp")).toBe(true);
    expect(s.getOwn(chat.id, U1, T)?.id).toBe(chat.id);
    expect(s.getOwn(chat.id, U2, T)).toBeNull();
    expect(s.getOwn(chat.id, U1, T + CONFIRMATION_TTL_MS)).toBeNull();
  });
});

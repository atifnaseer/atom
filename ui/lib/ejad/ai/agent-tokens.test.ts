import { describe, expect, it } from "vitest";
import {
  type AtomAccessToken,
  agentCeiling,
  agentDescription,
  asAgentToken,
  credentialIdFromToken,
  isExpiredAt,
  scopeFromDescription,
} from "@/lib/ejad/ai/agent-tokens";
import {
  claudeDesktopConfig,
  genericMcpConfig,
} from "@/lib/ejad/ai/mcp-settings";

const WS = "59c533c3-d794-4d4d-a2ff-3f74bab6bcde";
const CRED = "0f1e2d3c-4b5a-4968-8776-655443322110";

function row(over: Partial<AtomAccessToken> = {}): AtomAccessToken {
  return {
    credentialId: CRED,
    name: "Claude laptop",
    description: agentDescription("read"),
    status: "active",
    scoped: true,
    permissions: [
      {
        actions: ["read", "subscribe"],
        scopeMode: "tenant",
        tenantId: WS,
        objectKind: null,
        objectType: null,
        objectId: null,
      },
    ],
    expiresAt: "2027-01-01T00:00:00Z",
    lastUsedAt: null,
    createdAt: "2026-12-13T00:00:00Z",
    ...over,
  };
}

describe("AI agent tokens", () => {
  it("reads the credential id from Atom's token format only", () => {
    const token = `atom_${CRED.replaceAll("-", "")}_${"ab".repeat(32)}`;
    expect(credentialIdFromToken(token)).toBe(CRED);
    for (const bad of [
      "",
      "Bearer x",
      `atom_${CRED}_${"ab".repeat(32)}`,
      `atom_${CRED.replaceAll("-", "")}_short`,
      `atomc_${CRED.replaceAll("-", "")}_${"ab".repeat(32)}`,
    ])
      expect(credentialIdFromToken(bad)).toBeNull();
  });

  it("keeps the ceiling to one workspace, read and subscribe, for both scopes", () => {
    expect(agentCeiling(WS)).toEqual([
      { scopeMode: "tenant", tenantId: WS, actions: ["read", "subscribe"] },
    ]);
    expect(scopeFromDescription(agentDescription("commands"))).toBe("commands");
    expect(scopeFromDescription("my token")).toBeNull();
  });

  it("accepts the exact shape Ejad creates", () => {
    expect(asAgentToken(row())).toEqual({
      id: CRED,
      name: "Claude laptop",
      workspaceId: WS,
      scope: "read",
      expiresAt: "2027-01-01T00:00:00Z",
      lastUsedAt: null,
      createdAt: "2026-12-13T00:00:00Z",
    });
    expect(
      asAgentToken(row({ description: agentDescription("commands") }))?.scope,
    ).toBe("commands");
  });

  it("refuses other tokens and widened or changed ceilings", () => {
    const base = row().permissions[0];
    for (const bad of [
      row({ description: null }),
      row({ scoped: false }),
      row({ status: "revoked" }),
      row({ expiresAt: null }),
      row({ permissions: [] }),
      row({ permissions: [base, base] }),
      row({ permissions: [{ ...base, actions: ["read", "manage"] }] }),
      row({
        permissions: [{ ...base, scopeMode: "platform", tenantId: null }],
      }),
      row({ permissions: [{ ...base, objectKind: "resource" }] }),
    ])
      expect(asAgentToken(bad)).toBeNull();
  });

  it("treats a past or bad expiry as expired", () => {
    const now = Date.parse("2026-12-13T00:00:00Z");
    expect(isExpiredAt("2026-12-12T23:59:59Z", now)).toBe(true);
    expect(isExpiredAt("nope", now)).toBe(true);
    expect(isExpiredAt("2026-12-14T00:00:00Z", now)).toBe(false);
  });

  it("connection settings carry only the placeholder", () => {
    const url = "http://localhost:3001/api/mcp";
    for (const text of [claudeDesktopConfig(url), genericMcpConfig(url)]) {
      expect(text).toContain(url);
      expect(text).toContain("Bearer <YOUR_TOKEN>");
      expect(text).not.toMatch(/atom_[0-9a-f]{32}/);
      JSON.parse(text);
    }
  });
});

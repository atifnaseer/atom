import { describe, expect, it, vi } from "vitest";
import {
  type AtomAccessToken,
  agentDescription,
} from "@/lib/ejad/ai/agent-tokens";
import { authenticateAgent } from "@/lib/ejad/ai/mcp/auth";

const WS = "59c533c3-d794-4d4d-a2ff-3f74bab6bcde";
const USER = "00000000-0000-4000-8000-0000000000a1";
const CRED = "0f1e2d3c-4b5a-4968-8776-655443322110";
const TOKEN = `atom_${CRED.replaceAll("-", "")}_${"cd".repeat(32)}`;
const NOW = Date.parse("2026-12-13T12:00:00Z");

function row(over: Partial<AtomAccessToken> = {}): AtomAccessToken {
  return {
    credentialId: CRED,
    name: "Claude laptop",
    description: agentDescription("commands"),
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

function atom({
  introspect = 200,
  items = [row()],
  errors,
}: {
  introspect?: number;
  items?: AtomAccessToken[];
  errors?: unknown[];
} = {}) {
  return vi.fn(async (url: string, init: RequestInit) => {
    expect((init.headers as Record<string, string>).authorization).toBe(
      `Bearer ${TOKEN}`,
    );
    if (url.endsWith("/auth/introspect"))
      return introspect === 200
        ? Response.json({ active: true, entity_id: USER })
        : new Response(null, { status: introspect });
    return Response.json(
      errors
        ? { data: null, errors }
        : { data: { accessTokens: { total: items.length, items } } },
    );
  });
}

describe("authenticateAgent", () => {
  it("accepts an active AI agent token and returns its workspace and scope", async () => {
    const result = await authenticateAgent(`Bearer ${TOKEN}`, {
      fetch: atom(),
      now: NOW,
    });
    expect(result).toMatchObject({
      token: TOKEN,
      entityId: USER,
      agent: { id: CRED, workspaceId: WS, scope: "commands" },
    });
  });

  it.each([
    ["no header", null],
    ["not bearer", `Basic ${TOKEN}`],
    ["not an Atom token", "Bearer eyJhbGciOi.jwt.token"],
  ])("401 for %s, without calling Atom", async (_label, header) => {
    const fetch = atom();
    const result = await authenticateAgent(header, { fetch, now: NOW });
    expect(result).toMatchObject({ status: 401 });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("401 when Atom rejects the token (revoked, expired, unknown)", async () => {
    const result = await authenticateAgent(`Bearer ${TOKEN}`, {
      fetch: atom({ introspect: 401 }),
      now: NOW,
    });
    expect(result).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  it("401 when the token's row is missing or expired", async () => {
    expect(
      await authenticateAgent(`Bearer ${TOKEN}`, {
        fetch: atom({ items: [] }),
        now: NOW,
      }),
    ).toMatchObject({ status: 401 });
    expect(
      await authenticateAgent(`Bearer ${TOKEN}`, {
        fetch: atom({ items: [row({ expiresAt: "2026-12-13T11:00:00Z" })] }),
        now: NOW,
      }),
    ).toMatchObject({ status: 401 });
  });

  it("403 for an access token that is not an AI agent token", async () => {
    const result = await authenticateAgent(`Bearer ${TOKEN}`, {
      fetch: atom({ items: [row({ description: "ci token" })] }),
      now: NOW,
    });
    expect(result).toMatchObject({ status: 403, code: "NOT_AN_AGENT_TOKEN" });
  });

  it("502 when Atom cannot be reached, and never echoes the token", async () => {
    const result = await authenticateAgent(`Bearer ${TOKEN}`, {
      fetch: vi.fn(async () => {
        throw new TypeError(`fetch failed for ${TOKEN}`);
      }),
      now: NOW,
    });
    expect(result).toMatchObject({ status: 502 });
    expect(JSON.stringify(result)).not.toContain(TOKEN);
  });
});

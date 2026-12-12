// AI agent tokens: Atom access tokens made for an external AI agent (MCP).
//
// Everything about a token lives in Atom, next to its credential id:
// - the workspace and what the token can read are its *ceiling* (a scoped
//   token, one tenant-scoped permission with only read + subscribe), so Atom
//   itself refuses anything outside that workspace and any change;
// - the agent scope ("read" or "commands") is the token's description,
//   `ejad-ai-agent:<scope>`. A "commands" token may only *ask* for a
//   command: /api/mcp never sends one; the user approves and the app sends
//   it with the user's own session (see lib/ejad/ai/mcp).
//
// This file is shared by the server and the browser: no secrets, no I/O.

export type AgentScope = "read" | "commands";
export const AGENT_SCOPES: AgentScope[] = ["read", "commands"];

export const AGENT_TOKEN_MARKER = "ejad-ai-agent";
export const AGENT_EXPIRY_DAYS = [7, 30, 90] as const;
export type AgentExpiryDays = (typeof AGENT_EXPIRY_DAYS)[number];
export const AGENT_TOKEN_NAME_MAX = 64;

/** The only Atom actions an agent token's ceiling holds, whatever its scope. */
export const AGENT_CEILING_ACTIONS = ["read", "subscribe"] as const;

/** Atom's access-token format: atom_<credential id hex>_<secret hex>. */
const TOKEN_FORMAT = /^atom_([0-9a-f]{32})_[0-9a-f]{64}$/;

export function agentDescription(scope: AgentScope): string {
  return `${AGENT_TOKEN_MARKER}:${scope}`;
}

export function scopeFromDescription(
  description: string | null | undefined,
): AgentScope | null {
  if (description === agentDescription("read")) return "read";
  if (description === agentDescription("commands")) return "commands";
  return null;
}

/** The ceiling sent to createAccessToken: one workspace, read only. */
export function agentCeiling(workspaceId: string) {
  return [
    {
      scopeMode: "tenant",
      tenantId: workspaceId,
      actions: [...AGENT_CEILING_ACTIONS],
    },
  ];
}

/**
 * The credential id inside an Atom access token (not secret: Atom shows it
 * as the token's id). Null when the text is not an access token.
 */
export function credentialIdFromToken(token: string): string | null {
  const match = TOKEN_FORMAT.exec(token);
  if (!match) return null;
  const hex = match[1];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** An access token as Atom's accessTokens query lists it. */
export type AtomAccessToken = {
  credentialId: string;
  name: string;
  description: string | null;
  status: string;
  scoped: boolean;
  permissions: {
    actions: string[];
    scopeMode: string;
    tenantId: string | null;
    objectKind: string | null;
    objectType: string | null;
    objectId: string | null;
  }[];
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
};

export const ACCESS_TOKENS_QUERY = `
  query EjadAgentTokens($status: String, $limit: Int, $offset: Int) {
    accessTokens(status: $status, limit: $limit, offset: $offset) {
      total
      items {
        credentialId name description status scoped
        permissions { actions scopeMode tenantId objectKind objectType objectId }
        expiresAt lastUsedAt createdAt
      }
    }
  }
`;

/** An AI agent token as Ejad shows and enforces it. */
export type AgentToken = {
  id: string;
  name: string;
  workspaceId: string;
  scope: AgentScope;
  expiresAt: string;
  lastUsedAt: string | null;
  createdAt: string;
};

/**
 * Reads an Atom token as an AI agent token, or null when it is not one or
 * no longer has the exact shape Ejad created (for example its ceiling was
 * widened on the Profile page): such a token is never accepted by /api/mcp.
 */
export function asAgentToken(token: AtomAccessToken): AgentToken | null {
  const scope = scopeFromDescription(token.description);
  if (!scope || !token.scoped || token.status !== "active") return null;
  if (!token.expiresAt) return null;
  if (token.permissions.length !== 1) return null;
  const [permission] = token.permissions;
  if (
    permission.scopeMode !== "tenant" ||
    !permission.tenantId ||
    permission.objectKind ||
    permission.objectType ||
    permission.objectId ||
    permission.actions.length === 0 ||
    !permission.actions.every((action) =>
      (AGENT_CEILING_ACTIONS as readonly string[]).includes(action),
    )
  )
    return null;
  return {
    id: token.credentialId,
    name: token.name,
    workspaceId: permission.tenantId,
    scope,
    expiresAt: token.expiresAt,
    lastUsedAt: token.lastUsedAt,
    createdAt: token.createdAt,
  };
}

export function isExpiredAt(expiresAt: string, now: number): boolean {
  const at = Date.parse(expiresAt);
  return Number.isNaN(at) || at <= now;
}

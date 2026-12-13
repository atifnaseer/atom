// Authenticates an /api/mcp request: `Authorization: Bearer <AI agent
// token>`, checked with Atom on every request. Atom answers who the token
// belongs to (/auth/introspect: 401 when expired, revoked or unknown) and,
// asked with the same token, what the token is (its own accessTokens row:
// workspace ceiling and agent scope). Never the Ejad service token; the
// token is never logged or returned.

import "server-only";
import {
  ACCESS_TOKENS_QUERY,
  type AgentToken,
  type AtomAccessToken,
  asAgentToken,
  credentialIdFromToken,
  isExpiredAt,
} from "@/lib/ejad/ai/agent-tokens";
import type { FetchFn } from "@/lib/ejad/ai/tools/types";
import { isUuid } from "@/lib/ejad/messages";
import { getBackendBaseUrl, getGraphqlEndpoint } from "@/lib/graphql/client";

export type AgentAuth = {
  token: string;
  entityId: string;
  agent: AgentToken;
};

export type AuthFailure = {
  status: 401 | 403 | 502;
  code: string;
  message: string;
};

const INVALID: AuthFailure = {
  status: 401,
  code: "UNAUTHENTICATED",
  message:
    "Send Authorization: Bearer <AI agent token>. The token is missing, invalid, expired or revoked.",
};
const NOT_AGENT: AuthFailure = {
  status: 403,
  code: "NOT_AN_AGENT_TOKEN",
  message:
    "This access token is not an Ejad AI agent token. Create one in Ejad under AI agents.",
};
const UPSTREAM: AuthFailure = {
  status: 502,
  code: "ATOM_UNAVAILABLE",
  message: "The token could not be checked right now; try again.",
};

const PAGE = 100;
const MAX_PAGES = 10;
const TIMEOUT_MS = 10_000;

export async function authenticateAgent(
  authorization: string | null,
  options: { fetch?: FetchFn; now?: number } = {},
): Promise<AgentAuth | AuthFailure> {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? Date.now();
  const match = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? "");
  const token = match?.[1] ?? "";
  const credentialId = credentialIdFromToken(token);
  if (!credentialId) return INVALID;
  const headers = { authorization: `Bearer ${token}` };

  let entityId: string;
  try {
    const response = await doFetch(`${getBackendBaseUrl()}/auth/introspect`, {
      method: "GET",
      headers,
      cache: "no-store",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.status === 401 || response.status === 403) return INVALID;
    if (!response.ok) return UPSTREAM;
    const body = (await response.json()) as {
      active?: boolean;
      entity_id?: string;
    };
    if (body.active !== true || !body.entity_id || !isUuid(body.entity_id))
      return INVALID;
    entityId = body.entity_id;
  } catch {
    return UPSTREAM;
  }

  // The token's own row, read with the token (owner self-listing).
  let found: AtomAccessToken | undefined;
  for (let page = 0; page < MAX_PAGES && !found; page++) {
    let items: AtomAccessToken[];
    let total: number;
    try {
      const response = await doFetch(getGraphqlEndpoint(), {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        cache: "no-store",
        signal: AbortSignal.timeout(TIMEOUT_MS),
        body: JSON.stringify({
          query: ACCESS_TOKENS_QUERY,
          variables: { status: "active", limit: PAGE, offset: page * PAGE },
        }),
      });
      if (response.status === 401) return INVALID;
      const body = (await response.json()) as {
        data?: { accessTokens?: { total: number; items: AtomAccessToken[] } };
        errors?: { extensions?: { code?: string } }[];
      };
      if (body.errors?.length) {
        const code = body.errors[0]?.extensions?.code;
        return code === "UNAUTHENTICATED" ? INVALID : UPSTREAM;
      }
      if (!body.data?.accessTokens) return UPSTREAM;
      ({ items, total } = body.data.accessTokens);
    } catch {
      return UPSTREAM;
    }
    found = items.find((item) => item.credentialId === credentialId);
    if ((page + 1) * PAGE >= total) break;
  }
  if (!found) return INVALID;
  const agent = asAgentToken(found);
  if (!agent) return NOT_AGENT;
  if (isExpiredAt(agent.expiresAt, now)) return INVALID;
  return { token, entityId, agent };
}

export function isAuthFailure(
  value: AgentAuth | AuthFailure,
): value is AuthFailure {
  return "status" in value;
}

// Server side of the AI agents page: lists, creates and revokes the
// signed-in user's AI agent tokens in Atom, with the user's own session.
// The token text is returned once, by create, and never logged.

import "server-only";
import {
  ACCESS_TOKENS_QUERY,
  type AgentScope,
  type AgentToken,
  type AtomAccessToken,
  agentCeiling,
  agentDescription,
  asAgentToken,
} from "@/lib/ejad/ai/agent-tokens";
import {
  type GraphqlFn,
  WORKSPACES_QUERY,
  type Workspace,
} from "@/lib/ejad/workspaces";

const PAGE = 100;
const MAX_PAGES = 20;

export const CREATE_ACCESS_TOKEN_MUTATION = `
  mutation EjadCreateAgentToken($input: CreateAccessTokenInput!) {
    createAccessToken(input: $input) { credentialId token name expiresAt }
  }
`;

export const REVOKE_ACCESS_TOKEN_MUTATION = `
  mutation EjadRevokeAgentToken($credentialId: ID!) {
    revokeAccessToken(credentialId: $credentialId)
  }
`;

export type AgentTokenRow = AgentToken & { workspaceName: string | null };

/** The user's active AI agent tokens (other access tokens are left out). */
export async function listAgentTokens(gql: GraphqlFn): Promise<AgentToken[]> {
  const tokens: AgentToken[] = [];
  for (let page = 0; page < MAX_PAGES; page++) {
    const { accessTokens } = await gql<{
      accessTokens: { total: number; items: AtomAccessToken[] };
    }>({
      query: ACCESS_TOKENS_QUERY,
      variables: { status: "active", limit: PAGE, offset: page * PAGE },
    });
    for (const item of accessTokens.items) {
      const agent = asAgentToken(item);
      if (agent) tokens.push(agent);
    }
    if ((page + 1) * PAGE >= accessTokens.total) break;
  }
  return tokens.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function workspaceNames(
  gql: GraphqlFn,
): Promise<Map<string, string>> {
  const { tenants } = await gql<{ tenants: { items: Workspace[] } }>({
    query: WORKSPACES_QUERY,
    variables: { limit: 500, offset: 0 },
  });
  return new Map(tenants.items.map((w) => [w.id, w.name]));
}

export async function createAgentToken(
  gql: GraphqlFn,
  input: {
    name: string;
    workspaceId: string;
    scope: AgentScope;
    expiresAt: Date;
  },
): Promise<{ id: string; token: string; name: string; expiresAt: string }> {
  const { createAccessToken } = await gql<{
    createAccessToken: {
      credentialId: string;
      token: string;
      name: string;
      expiresAt: string;
    };
  }>({
    query: CREATE_ACCESS_TOKEN_MUTATION,
    variables: {
      input: {
        name: input.name,
        description: agentDescription(input.scope),
        expiresAt: input.expiresAt.toISOString(),
        scoped: true,
        permissions: agentCeiling(input.workspaceId),
      },
    },
  });
  return {
    id: createAccessToken.credentialId,
    token: createAccessToken.token,
    name: createAccessToken.name,
    expiresAt: createAccessToken.expiresAt,
  };
}

export async function revokeAgentToken(
  gql: GraphqlFn,
  credentialId: string,
): Promise<void> {
  await gql({
    query: REVOKE_ACCESS_TOKEN_MUTATION,
    variables: { credentialId },
  });
}

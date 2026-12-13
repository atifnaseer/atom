// The workspace's "AI assistant enabled" switch, checked for every MCP
// request (Phase A3.1): when an Admin turns it off, AI agents are refused
// for that workspace just as the in-app assistant is.

import { assistantEnabled } from "@/lib/ejad/ai/assistant/types";
import type { GraphqlFn } from "@/lib/ejad/workspaces";

export const WORKSPACE_AI_QUERY =
  "query EjadMcpWorkspace($id: ID!) { tenant(id: $id) { id attributes } }";

/**
 * "on", "off", or "unknown" when the workspace could not be read with the
 * agent's own token (the request is then refused too: fail closed).
 */
export async function agentWorkspaceSwitch(
  gql: GraphqlFn,
  workspaceId: string,
): Promise<"on" | "off" | "unknown"> {
  try {
    const { tenant } = await gql<{
      tenant: { id: string; attributes: Record<string, unknown> | null } | null;
    }>({ query: WORKSPACE_AI_QUERY, variables: { id: workspaceId } });
    if (!tenant || tenant.id !== workspaceId) return "unknown";
    return assistantEnabled(tenant.attributes) ? "on" : "off";
  } catch {
    return "unknown";
  }
}

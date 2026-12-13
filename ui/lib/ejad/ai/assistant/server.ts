// Server-side pieces of the in-app assistant shared by its routes.

import "server-only";
import { assistantEnabled } from "@/lib/ejad/ai/assistant/types";
import { aiEnabled } from "@/lib/ejad/ai/provider";
import { graphqlServer } from "@/lib/graphql/server";

export const ASSISTANT_DISABLED =
  "The AI assistant is turned off for this workspace.";
export const ASSISTANT_NOT_CONFIGURED =
  "The AI assistant is not set up on this server.";

export const BUDGET_EXHAUSTED =
  "The AI assistant has used today's allowance for this workspace. Please try again tomorrow.";
export const BAD_QUESTION = "Write a question of at most 2000 characters.";
export const COMMAND_NOT_APPROVED =
  "Approve this command first; nothing was sent.";

export type AssistantWorkspace = { id: string; name: string; enabled: boolean };

/** The workspace's name and its "AI assistant enabled" switch, as the user. */
export async function loadAssistantWorkspace(
  workspaceId: string,
): Promise<AssistantWorkspace | null> {
  const { tenant } = await graphqlServer<{
    tenant: {
      id: string;
      name: string;
      attributes: Record<string, unknown> | null;
    } | null;
  }>({
    query:
      "query EjadAssistantWorkspace($id: ID!) { tenant(id: $id) { id name attributes } }",
    variables: { id: workspaceId },
  });
  if (!tenant) return null;
  return {
    id: tenant.id,
    name: tenant.name,
    enabled: assistantEnabled(tenant.attributes),
  };
}

/** Whether the server has a model provider at all (AI_PROVIDER). */
export function assistantConfigured() {
  return aiEnabled();
}

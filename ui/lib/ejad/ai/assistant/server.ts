// Server-side pieces of the in-app assistant shared by its routes.

import "server-only";
import { getServerToken } from "@/lib/auth/session";
import type { Ability } from "@/lib/ejad/access";
import {
  atomErrorResponse,
  fail,
  type Guarded,
  requireWorkspaceAbility,
} from "@/lib/ejad/access-server";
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

export type AssistantGuarded =
  | { error: Response }
  | {
      guard: Extract<Guarded, { access: unknown }>;
      token: string;
      workspace: AssistantWorkspace;
    };

/**
 * The checks every assistant route shares: login, `ability` in the selected
 * workspace, a model provider on this server, and the workspace's "AI
 * assistant enabled" switch (403 AI_DISABLED when off).
 */
export async function requireAssistant(
  ability: Ability,
): Promise<AssistantGuarded> {
  const guard = await requireWorkspaceAbility(ability);
  if ("error" in guard) return { error: guard.error };
  const token = await getServerToken();
  if (!token) return { error: fail("missing authentication", 401) };
  if (!assistantConfigured())
    return { error: fail(ASSISTANT_NOT_CONFIGURED, 503, "AI_NOT_CONFIGURED") };
  let workspace: AssistantWorkspace | null;
  try {
    workspace = await loadAssistantWorkspace(guard.workspaceId);
  } catch (error) {
    return { error: atomErrorResponse(error) };
  }
  if (!workspace) return { error: fail("Select a workspace first.", 400) };
  if (!workspace.enabled)
    return { error: fail(ASSISTANT_DISABLED, 403, "AI_DISABLED") };
  return { guard, token, workspace };
}

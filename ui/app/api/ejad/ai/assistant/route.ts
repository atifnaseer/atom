import { NextResponse } from "next/server";
import {
  atomErrorResponse,
  requireWorkspaceAbility,
} from "@/lib/ejad/access-server";
import {
  assistantConfigured,
  loadAssistantWorkspace,
} from "@/lib/ejad/ai/assistant/server";
import { getAiProvider } from "@/lib/ejad/ai/provider";

/**
 * Whether the assistant is available in the selected workspace, for the
 * top bar button and the panel header. Never any credential.
 */
export async function GET() {
  const guard = await requireWorkspaceAbility("view");
  if ("error" in guard) return guard.error;
  let workspace: Awaited<ReturnType<typeof loadAssistantWorkspace>>;
  try {
    workspace = await loadAssistantWorkspace(guard.workspaceId);
  } catch (error) {
    return atomErrorResponse(error);
  }
  let region: string | null = null;
  let configured = assistantConfigured();
  if (configured) {
    try {
      region = getAiProvider().region;
    } catch {
      configured = false;
    }
  }
  return NextResponse.json({
    configured,
    enabled: workspace?.enabled ?? false,
    workspace: workspace ? { id: workspace.id, name: workspace.name } : null,
    role: guard.access.role,
    canCommand: guard.access.can.manage,
    region,
  });
}

import { NextResponse } from "next/server";
import { requireWorkspaceAbility } from "@/lib/ejad/access-server";
import {
  confirmationView,
  sharedConfirmationStore,
} from "@/lib/ejad/ai/tools/confirmations";

/**
 * The signed-in user's own pending AI command approvals in the selected
 * workspace (from the in-app assistant and from AI agents over MCP), for
 * /ai/approvals. Nobody sees another user's approvals.
 */
export async function GET() {
  const guard = await requireWorkspaceAbility("view");
  if ("error" in guard) return guard.error;
  const entries = sharedConfirmationStore().list(
    guard.entityId,
    guard.workspaceId,
    Date.now(),
  );
  return NextResponse.json({
    workspaceId: guard.workspaceId,
    canApprove: guard.access.can.manage,
    approvals: entries.map(confirmationView),
  });
}

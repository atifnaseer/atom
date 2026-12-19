import { NextResponse } from "next/server";
import { getServerToken } from "@/lib/auth/session";
import {
  atomErrorResponse,
  fail,
  requireWorkspaceAbility,
} from "@/lib/ejad/access-server";
import {
  ASSISTANT_DISABLED,
  COMMAND_NOT_APPROVED,
  loadAssistantWorkspace,
} from "@/lib/ejad/ai/assistant/server";
import { runAiTool } from "@/lib/ejad/ai/tools";
import { sharedConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
import { isFixTool } from "@/lib/ejad/ai/tools/fix-tools";
import { isUuid } from "@/lib/ejad/messages";

const NOT_FOUND = "This confirmation has expired or does not exist.";

type Ctx = RouteContext<"/api/ejad/ai/confirmations/[id]/send">;

/**
 * Sends a command the in-app assistant proposed, after the user approved
 * it (POST /api/ejad/ai/confirmations/[id]). Runs in the user's session
 * with their own token: the tools runner checks the role (Operator or
 * Admin), the approval of this exact command, and the audit gate, and the
 * approval is used once. The model has no part in this step.
 */
export async function POST(_request: Request, ctx: Ctx) {
  const guard = await requireWorkspaceAbility("manage");
  if ("error" in guard) return guard.error;
  const token = await getServerToken();
  if (!token) return fail("missing authentication", 401);
  const { id } = await ctx.params;
  if (!isUuid(id)) return fail(NOT_FOUND, 404, "NOT_FOUND");

  try {
    const workspace = await loadAssistantWorkspace(guard.workspaceId);
    if (!workspace?.enabled)
      return fail(ASSISTANT_DISABLED, 403, "AI_DISABLED");
  } catch (error) {
    return atomErrorResponse(error);
  }

  const store = sharedConfirmationStore();
  const entry = store.get(id, guard.entityId, guard.workspaceId, Date.now());
  if (!entry || entry.origin !== "chat" || !entry.request)
    return fail(NOT_FOUND, 404, "NOT_FOUND");
  // Diagnose fixes are made by the app through the existing routes, and
  // reported to ./result; this route only sends commands.
  if (isFixTool(entry.tool)) return fail(NOT_FOUND, 404, "NOT_FOUND");
  if (!entry.approved) return fail(COMMAND_NOT_APPROVED, 409, "NOT_APPROVED");

  const result = await runAiTool(
    entry.tool,
    { ...entry.request, confirm: true },
    {
      token,
      entityId: guard.entityId,
      workspaceId: guard.workspaceId,
      tokenScope: "write",
      lockWorkspace: true,
    },
  );
  // Whatever happened, this approval is finished (used once).
  store.decline(entry.id, guard.entityId, guard.workspaceId, Date.now());
  if (!result.ok)
    return fail(
      result.error.message,
      result.error.code === "FORBIDDEN" ? 403 : 502,
      result.error.code,
    );
  return NextResponse.json({ sent: true, result: result.data });
}

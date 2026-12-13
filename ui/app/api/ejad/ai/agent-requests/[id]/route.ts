import { NextResponse } from "next/server";
import { getServerSession, getServerToken } from "@/lib/auth/session";
import { ABILITY_DENIED, type Ability } from "@/lib/ejad/access";
import { atomErrorResponse, fail, loadAccess } from "@/lib/ejad/access-server";
import {
  ASSISTANT_DISABLED,
  loadAssistantWorkspace,
} from "@/lib/ejad/ai/assistant/server";
import { runAiTool } from "@/lib/ejad/ai/tools";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import {
  confirmationView,
  type PendingConfirmation,
  sharedConfirmationStore,
} from "@/lib/ejad/ai/tools/confirmations";
import { isUuid } from "@/lib/ejad/messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { graphqlServer } from "@/lib/graphql/server";

const NOT_FOUND = "This request has expired or does not exist.";

type Ctx = RouteContext<"/api/ejad/ai/agent-requests/[id]">;

/**
 * A command an external AI agent asked for over MCP (send_command). Only
 * the user, signed in here, can approve it; approving sends it with the
 * user's own session (the agent token can never reach device keys). The
 * entry must be the user's own, and approving needs the Operator or Admin
 * role in the entry's workspace.
 */
async function guard(ctx: Ctx, ability: Ability) {
  const session = await getServerSession();
  const token = await getServerToken();
  if (!session || !token) return { error: fail("missing authentication", 401) };
  const { id } = await ctx.params;
  if (!isUuid(id)) return { error: fail(NOT_FOUND, 404, "NOT_FOUND") };
  const entry = sharedConfirmationStore().getOwn(
    id,
    session.entityId,
    Date.now(),
  );
  if (!entry || entry.origin !== "mcp" || !entry.request)
    return { error: fail(NOT_FOUND, 404, "NOT_FOUND") };
  try {
    const access = await loadAccess(session.entityId, entry.workspaceId);
    if (!access.can[ability])
      return { error: fail(ABILITY_DENIED[ability], 403, "FORBIDDEN") };
  } catch (error) {
    return { error: atomErrorResponse(error) };
  }
  return { entry, entityId: session.entityId, token };
}

async function audited(
  entry: PendingConfirmation,
  suffix: "confirmed" | "declined",
) {
  await createAuditSink(graphqlServer as GraphqlFn)({
    userId: entry.userId,
    tool: `${entry.tool}_${suffix}`,
    workspaceId: entry.workspaceId,
    targetIds: entry.targetIds,
    ok: true,
    errorCode: null,
  });
}

async function workspaceName(id: string): Promise<string | null> {
  try {
    const { tenant } = await graphqlServer<{ tenant: { name: string } | null }>(
      {
        query:
          "query EjadAgentRequestWorkspace($id: ID!) { tenant(id: $id) { name } }",
        variables: { id },
      },
    );
    return tenant?.name ?? null;
  } catch {
    return null;
  }
}

export async function GET(_request: Request, ctx: Ctx) {
  const g = await guard(ctx, "view");
  if ("error" in g) return g.error;
  const access = await loadAccess(g.entityId, g.entry.workspaceId).catch(
    () => null,
  );
  return NextResponse.json({
    request: confirmationView(g.entry),
    workspace: {
      id: g.entry.workspaceId,
      name: await workspaceName(g.entry.workspaceId),
    },
    canApprove: Boolean(access?.can.manage),
  });
}

/** Approve and send, as the signed-in user. */
export async function POST(_request: Request, ctx: Ctx) {
  const g = await guard(ctx, "manage");
  if ("error" in g) return g.error;
  // An Admin may have turned AI off for the workspace since the request.
  try {
    const workspace = await loadAssistantWorkspace(g.entry.workspaceId);
    if (!workspace?.enabled)
      return fail(ASSISTANT_DISABLED, 403, "AI_DISABLED");
  } catch (error) {
    return atomErrorResponse(error);
  }
  const store = sharedConfirmationStore();
  const now = Date.now();
  const entry = store.approve(g.entry.id, g.entityId, g.entry.workspaceId, now);
  if (!entry || !entry.request) return fail(NOT_FOUND, 404, "NOT_FOUND");
  await audited(entry, "confirmed");
  const result = await runAiTool(
    entry.tool,
    { ...entry.request, confirm: true },
    {
      token: g.token,
      entityId: g.entityId,
      workspaceId: entry.workspaceId,
      tokenScope: "write",
      confirmationOrigin: "mcp",
    },
  );
  // Whatever happened, this request is finished (used once).
  store.decline(entry.id, g.entityId, entry.workspaceId, Date.now());
  if (!result.ok)
    return fail(
      result.error.message,
      result.error.code === "FORBIDDEN" ? 403 : 502,
      result.error.code,
    );
  return NextResponse.json({ sent: true, result: result.data });
}

/** Decline: the request is removed and nothing is sent. */
export async function DELETE(_request: Request, ctx: Ctx) {
  const g = await guard(ctx, "view");
  if ("error" in g) return g.error;
  const entry = sharedConfirmationStore().decline(
    g.entry.id,
    g.entityId,
    g.entry.workspaceId,
    Date.now(),
  );
  if (!entry) return fail(NOT_FOUND, 404, "NOT_FOUND");
  await audited(entry, "declined");
  return NextResponse.json({ ok: true });
}

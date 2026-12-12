import { NextResponse } from "next/server";
import { fail, requireWorkspaceAbility } from "@/lib/ejad/access-server";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import {
  confirmationView,
  type PendingConfirmation,
  sharedConfirmationStore,
} from "@/lib/ejad/ai/tools/confirmations";
import { isUuid } from "@/lib/ejad/messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { graphqlServer } from "@/lib/graphql/server";

const NOT_FOUND = "This confirmation has expired or does not exist.";

type Ctx = RouteContext<"/api/ejad/ai/confirmations/[id]">;

/**
 * The user's own answer to an AI write request (send_command). Only this
 * route, in the user's session, can approve: no AI tool can. Needs the role
 * that may send commands (Admin, Operator) in the selected workspace, and
 * the entry must belong to this user and workspace.
 */
async function guard(ctx: Ctx) {
  const guarded = await requireWorkspaceAbility("manage");
  if ("error" in guarded) return guarded;
  const { id } = await ctx.params;
  if (!isUuid(id)) return { error: fail(NOT_FOUND, 404, "NOT_FOUND") };
  return { ...guarded, id };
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

export async function GET(_request: Request, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const entry = sharedConfirmationStore().get(
    g.id,
    g.entityId,
    g.workspaceId,
    Date.now(),
  );
  if (!entry) return fail(NOT_FOUND, 404, "NOT_FOUND");
  return NextResponse.json({ confirmation: confirmationView(entry) });
}

/** Approve: the next matching call with confirm: true may send, once. */
export async function POST(_request: Request, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const entry = sharedConfirmationStore().approve(
    g.id,
    g.entityId,
    g.workspaceId,
    Date.now(),
  );
  if (!entry) return fail(NOT_FOUND, 404, "NOT_FOUND");
  await audited(entry, "confirmed");
  return NextResponse.json({ confirmation: confirmationView(entry) });
}

/** Decline: the entry is removed and nothing is sent. */
export async function DELETE(_request: Request, ctx: Ctx) {
  const g = await guard(ctx);
  if ("error" in g) return g.error;
  const entry = sharedConfirmationStore().decline(
    g.id,
    g.entityId,
    g.workspaceId,
    Date.now(),
  );
  if (!entry) return fail(NOT_FOUND, 404, "NOT_FOUND");
  await audited(entry, "declined");
  return NextResponse.json({ ok: true });
}

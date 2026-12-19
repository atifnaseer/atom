import { NextResponse } from "next/server";
import { fail } from "@/lib/ejad/access-server";
import { requireAssistant } from "@/lib/ejad/ai/assistant/server";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import { sharedConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
import {
  type FixSummary,
  hasConnection,
  isFixTool,
} from "@/lib/ejad/ai/tools/fix-tools";
import { CHANNEL_QUERY, type Channel } from "@/lib/ejad/channels";
import { isUuid } from "@/lib/ejad/messages";
import { storeState } from "@/lib/ejad/store-messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { graphqlServer } from "@/lib/graphql/server";

const NOT_FOUND = "This confirmation has expired or does not exist.";
const NOT_APPROVED = "Approve this fix first; nothing was changed.";
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

type Ctx = RouteContext<"/api/ejad/ai/confirmations/[id]/result">;

const gql = graphqlServer as GraphqlFn;

/** The fix's real state now, read as the user (null when unreadable). */
async function applied(
  workspaceId: string,
  summary: FixSummary,
): Promise<boolean | null> {
  try {
    if (summary.action === "connect")
      return await hasConnection(
        gql,
        workspaceId,
        summary.device.id,
        summary.channel.id,
        summary.type,
      );
    const { resource } = await gql<{ resource: Channel | null }>({
      query: CHANNEL_QUERY,
      variables: { id: summary.channel.id },
    });
    return resource ? storeState(resource).enabled : null;
  } catch {
    return null;
  }
}

/**
 * The outcome of an approved diagnose fix (connect_device,
 * set_channel_storage). The browser makes the change itself through the
 * existing routes in the user's session (/api/ejad/connections,
 * /api/ejad/channels/[id]/store) right after the user approved; this route
 * then checks the real state as the user, uses the approval up and audits
 * the result as one `connect_device` / `set_channel_storage` row.
 * Body: { ok: boolean, code?: string }.
 */
export async function POST(request: Request, ctx: Ctx) {
  const ready = await requireAssistant("manage");
  if ("error" in ready) return ready.error;
  const { guard } = ready;
  const { id } = await ctx.params;
  if (!isUuid(id)) return fail(NOT_FOUND, 404, "NOT_FOUND");
  const body = (await request.json().catch(() => null)) as {
    ok?: unknown;
    code?: unknown;
  } | null;
  if (typeof body?.ok !== "boolean")
    return fail("ok must be true or false.", 400, "BAD_REQUEST");

  const store = sharedConfirmationStore();
  const entry = store.get(id, guard.entityId, guard.workspaceId, Date.now());
  if (!entry || entry.origin !== "chat" || !isFixTool(entry.tool))
    return fail(NOT_FOUND, 404, "NOT_FOUND");
  if (!entry.approved) return fail(NOT_APPROVED, 409, "NOT_APPROVED");

  const summary = entry.summary as FixSummary;
  const state = await applied(guard.workspaceId, summary);
  // The state Atom shows wins over what the browser reports.
  const ok = state ?? body.ok;
  // Used once, whatever happened.
  store.decline(entry.id, guard.entityId, guard.workspaceId, Date.now());
  const reported =
    typeof body.code === "string" && CODE.test(body.code) ? body.code : null;
  await createAuditSink(gql)({
    userId: guard.entityId,
    tool: entry.tool,
    workspaceId: guard.workspaceId,
    targetIds: entry.targetIds,
    ok,
    errorCode: ok ? null : (reported ?? "NOT_APPLIED"),
  }).catch(() => "none");
  return NextResponse.json({
    applied: ok,
    verified: state !== null,
    tool: entry.tool,
  });
}

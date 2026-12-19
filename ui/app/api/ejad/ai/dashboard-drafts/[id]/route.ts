import { NextResponse } from "next/server";
import { atomErrorResponse, fail } from "@/lib/ejad/access-server";
import { requireAssistant } from "@/lib/ejad/ai/assistant/server";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import { DASHBOARD_TOOL } from "@/lib/ejad/ai/tools/dashboard-tool";
import {
  type DashboardDraft,
  sharedDraftStore,
} from "@/lib/ejad/ai/tools/drafts";
import {
  createDashboard,
  DASHBOARD_QUERY,
  type Dashboard,
  dashboardName,
  isDashboardOf,
  parseWidget,
  saveDashboardLayout,
} from "@/lib/ejad/dashboards";
import { isUuid } from "@/lib/ejad/messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { AtomGraphqlError } from "@/lib/graphql/client";
import { graphqlServer } from "@/lib/graphql/server";

const NOT_FOUND = "This dashboard draft has expired or does not exist.";
const OUTDATED =
  "The dashboard was changed since this draft was made. Ask the assistant again.";
const INVALID = "This dashboard draft is not valid any more.";

type Ctx = RouteContext<"/api/ejad/ai/dashboard-drafts/[id]">;

const gql = graphqlServer as GraphqlFn;

async function audit(
  draft: DashboardDraft,
  suffix: "saved" | "discarded",
  ok: boolean,
  errorCode: string | null,
  dashboardId: string | null,
) {
  const channelIds = draft.layout.flatMap((w) =>
    "channelId" in w ? [w.channelId] : [],
  );
  await createAuditSink(gql)({
    userId: draft.userId,
    tool: `${DASHBOARD_TOOL}_${suffix}`,
    workspaceId: draft.workspaceId,
    targetIds: [...(dashboardId ? [dashboardId] : []), ...new Set(channelIds)],
    ok,
    errorCode,
  }).catch(() => "none");
}

/**
 * Create / Apply changes on a draft from propose_dashboard. Saves with the
 * user's own session through the same dashboard functions the Dashboards
 * pages use (Atom createResource / updateResource), so only roles that may
 * manage dashboards (Operator, Admin) can save; Atom checks it again.
 * The draft is checked against the Phase 7 widget format once more, used
 * once, and the save is audited (propose_dashboard_saved).
 */
export async function POST(_request: Request, ctx: Ctx) {
  const ready = await requireAssistant("manage");
  if ("error" in ready) return ready.error;
  const { guard } = ready;
  const { id } = await ctx.params;
  if (!isUuid(id)) return fail(NOT_FOUND, 404, "NOT_FOUND");
  const store = sharedDraftStore();
  const now = Date.now();
  const draft = store.get(id, guard.entityId, guard.workspaceId, now);
  if (!draft) return fail(NOT_FOUND, 404, "NOT_FOUND");

  const layout = draft.layout.map((w) => parseWidget(w));
  if (layout.some((w) => w === null) || layout.length === 0) {
    store.take(id, guard.entityId, guard.workspaceId, now);
    await audit(draft, "saved", false, "INVALID_DRAFT", draft.dashboardId);
    return fail(INVALID, 400, "INVALID_DRAFT");
  }
  const widgets = layout.filter((w) => w !== null);

  try {
    let saved: Dashboard;
    if (draft.mode === "create") {
      saved = await createDashboard(
        gql,
        guard.workspaceId,
        draft.title,
        widgets,
      );
    } else {
      const dashboardId = draft.dashboardId ?? "";
      const { resource } = await gql<{ resource: Dashboard | null }>({
        query: DASHBOARD_QUERY,
        variables: { id: dashboardId },
      });
      if (!isDashboardOf(resource, guard.workspaceId)) {
        store.take(id, guard.entityId, guard.workspaceId, now);
        await audit(draft, "saved", false, "NOT_FOUND", dashboardId);
        return fail(NOT_FOUND, 404, "NOT_FOUND");
      }
      if ((resource.updatedAt ?? resource.createdAt) !== draft.baseUpdatedAt) {
        store.take(id, guard.entityId, guard.workspaceId, now);
        await audit(draft, "saved", false, "DRAFT_OUTDATED", dashboardId);
        return fail(OUTDATED, 409, "DRAFT_OUTDATED");
      }
      saved = await saveDashboardLayout(gql, dashboardId, widgets);
    }
    store.take(id, guard.entityId, guard.workspaceId, now);
    await audit(draft, "saved", true, null, saved.id);
    return NextResponse.json({
      dashboard: { id: saved.id, name: dashboardName(saved) },
    });
  } catch (error) {
    const code =
      error instanceof AtomGraphqlError
        ? String(error.errors[0]?.extensions?.code ?? "ATOM_ERROR")
        : "SAVE_FAILED";
    await audit(draft, "saved", false, code, draft.dashboardId);
    if (error instanceof AtomGraphqlError) return atomErrorResponse(error);
    return fail("The dashboard could not be saved.", 502, "SAVE_FAILED");
  }
}

/** Discard: the draft is dropped; nothing was ever saved. */
export async function DELETE(_request: Request, ctx: Ctx) {
  const ready = await requireAssistant("view");
  if ("error" in ready) return ready.error;
  const { guard } = ready;
  const { id } = await ctx.params;
  if (!isUuid(id)) return fail(NOT_FOUND, 404, "NOT_FOUND");
  const draft = sharedDraftStore().take(
    id,
    guard.entityId,
    guard.workspaceId,
    Date.now(),
  );
  if (!draft) return fail(NOT_FOUND, 404, "NOT_FOUND");
  await audit(draft, "discarded", true, null, draft.dashboardId);
  return NextResponse.json({ ok: true });
}

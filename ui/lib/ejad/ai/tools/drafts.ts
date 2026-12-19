// Dashboard drafts from propose_dashboard (Phase AI-3, C4). A draft is only
// a proposal: nothing is saved until the user clicks Create / Apply in the
// chat, which calls /api/ejad/ai/dashboard-drafts/[id] in their session.
// A draft is bound to one user and workspace, expires after DRAFT_TTL_MS
// and is used once. Kept in this server process's memory, like the
// command confirmations (one UI server instance).

import type { Widget } from "@/lib/ejad/dashboards";

export const DRAFT_TTL_MS = 30 * 60_000;
export const MAX_DRAFTS_PER_USER = 10;

export type DraftChange =
  | {
      op: "add";
      type: Widget["type"];
      title: string;
      channel: string | null;
      measurements: string[];
    }
  | { op: "remove"; type: Widget["type"]; title: string };

export type DashboardDraft = {
  id: string;
  userId: string;
  workspaceId: string;
  mode: "create" | "update";
  title: string;
  /** update: the dashboard the draft changes, and its version then. */
  dashboardId: string | null;
  baseUpdatedAt: string | null;
  layout: Widget[];
  changes: DraftChange[];
  /** Channel names by id, for the preview card. */
  channels: Record<string, string>;
  createdAt: number;
  expiresAt: number;
};

export type DraftStore = {
  put(
    draft: Omit<DashboardDraft, "id" | "createdAt" | "expiresAt">,
    now: number,
  ): DashboardDraft;
  /** The user's own unexpired draft in this workspace. */
  get(
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ): DashboardDraft | null;
  /** Removes and returns the user's own draft (used once). */
  take(
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ): DashboardDraft | null;
};

export function createDraftStore(
  newId: () => string = () => crypto.randomUUID(),
): DraftStore {
  const drafts = new Map<string, DashboardDraft>();
  const prune = (now: number) => {
    for (const [id, d] of drafts) if (d.expiresAt <= now) drafts.delete(id);
  };
  const own = (
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ) => {
    prune(now);
    const d = drafts.get(id);
    return d && d.userId === userId && d.workspaceId === workspaceId ? d : null;
  };
  return {
    put(draft, now) {
      prune(now);
      const mine = [...drafts.values()]
        .filter((d) => d.userId === draft.userId)
        .sort((a, b) => a.createdAt - b.createdAt);
      while (mine.length >= MAX_DRAFTS_PER_USER) {
        const oldest = mine.shift();
        if (oldest) drafts.delete(oldest.id);
      }
      const entry: DashboardDraft = {
        ...draft,
        id: newId(),
        createdAt: now,
        expiresAt: now + DRAFT_TTL_MS,
      };
      drafts.set(entry.id, entry);
      return entry;
    },
    get: own,
    take(id, userId, workspaceId, now) {
      const d = own(id, userId, workspaceId, now);
      if (d) drafts.delete(id);
      return d;
    },
  };
}

/** One store per server process (survives dev hot reloads). */
export function sharedDraftStore(): DraftStore {
  const g = globalThis as { __ejadAiDashboardDraftsV1?: DraftStore };
  g.__ejadAiDashboardDraftsV1 ??= createDraftStore();
  return g.__ejadAiDashboardDraftsV1;
}

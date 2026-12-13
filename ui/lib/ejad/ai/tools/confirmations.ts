// Confirmations for AI write tools (send_command). The model can only ask:
// a call without an approved confirmation returns CONFIRMATION_REQUIRED and
// records a pending entry. Approving it is a user action through the app
// (/api/ejad/ai/confirmations/[id], the user's own session); no tool can
// approve. An entry is bound to one user, workspace, tool and exact action
// (fingerprint), expires after CONFIRMATION_TTL_MS and is used once.
//
// Kept in this server process's memory: fine for one UI server; several
// instances would need a shared store.

import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";

export const CONFIRMATION_TTL_MS = 5 * 60_000;
/** Most pending entries per user; the oldest is dropped beyond this. */
export const MAX_PENDING_PER_USER = 10;

export type ConfirmationKey = {
  userId: string;
  workspaceId: string;
  tool: string;
  fingerprint: string;
};

export type PendingConfirmation = ConfirmationKey & {
  id: string;
  /**
   * "chat": the in-app assistant; after the user approves, the app sends
   * `request` with the user's session (/api/ejad/ai/confirmations/[id]/send).
   * "mcp": an external agent asked; the app sends `request` with the user's
   * session when the user approves (see /api/ejad/ai/agent-requests).
   */
  origin: "chat" | "mcp";
  /** The tool input the app sends on approval (never `confirm`). */
  request?: Record<string, unknown>;
  summary: Record<string, unknown>;
  targetIds: string[];
  createdAt: number;
  expiresAt: number;
  approved: boolean;
};

export type ConfirmationStore = {
  /** The pending entry for `key` (reused while unexpired), or a new one. */
  request(
    key: ConfirmationKey,
    details: ConfirmationDetails,
    now: number,
  ): PendingConfirmation;
  /** The user's own unexpired entry in this workspace, if any. */
  get(
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ): PendingConfirmation | null;
  /** The user's own unexpired entries in this workspace, oldest first. */
  list(userId: string, workspaceId: string, now: number): PendingConfirmation[];
  /** The user's own unexpired entry, in whatever workspace it is. */
  getOwn(id: string, userId: string, now: number): PendingConfirmation | null;
  /** Marks the entry approved. Only its own user, in its own workspace. */
  approve(
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ): PendingConfirmation | null;
  /** Removes the entry. Only its own user, in its own workspace. */
  decline(
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ): PendingConfirmation | null;
  /**
   * Removes and returns true when an approved, unexpired entry of `origin`
   * (default "chat") matches `key`.
   */
  consume(key: ConfirmationKey, now: number, origin?: "chat" | "mcp"): boolean;
};

export type ConfirmationDetails = {
  summary: Record<string, unknown>;
  targetIds: string[];
  origin?: "chat" | "mcp";
  request?: Record<string, unknown>;
};

function sameKey(a: ConfirmationKey, b: ConfirmationKey) {
  return (
    a.userId === b.userId &&
    a.workspaceId === b.workspaceId &&
    a.tool === b.tool &&
    a.fingerprint === b.fingerprint
  );
}

export function createConfirmationStore(
  newId: () => string = () => crypto.randomUUID(),
): ConfirmationStore {
  const entries = new Map<string, PendingConfirmation>();

  const prune = (now: number) => {
    for (const [id, entry] of entries)
      if (entry.expiresAt <= now) entries.delete(id);
  };
  const own = (
    id: string,
    userId: string,
    workspaceId: string,
    now: number,
  ) => {
    prune(now);
    const entry = entries.get(id);
    return entry && entry.userId === userId && entry.workspaceId === workspaceId
      ? entry
      : null;
  };

  return {
    request(key, details, now) {
      prune(now);
      const origin = details.origin ?? "chat";
      for (const entry of entries.values())
        if (sameKey(entry, key) && entry.origin === origin) return entry;
      const mine = [...entries.values()]
        .filter((e) => e.userId === key.userId)
        .sort((a, b) => a.createdAt - b.createdAt);
      while (mine.length >= MAX_PENDING_PER_USER) {
        const oldest = mine.shift();
        if (oldest) entries.delete(oldest.id);
      }
      const entry: PendingConfirmation = {
        ...key,
        id: newId(),
        origin,
        ...(details.request ? { request: details.request } : {}),
        summary: details.summary,
        targetIds: details.targetIds,
        createdAt: now,
        expiresAt: now + CONFIRMATION_TTL_MS,
        approved: false,
      };
      entries.set(entry.id, entry);
      return entry;
    },
    get: own,
    list(userId, workspaceId, now) {
      prune(now);
      return [...entries.values()]
        .filter((e) => e.userId === userId && e.workspaceId === workspaceId)
        .sort((a, b) => a.createdAt - b.createdAt);
    },
    getOwn(id, userId, now) {
      prune(now);
      const entry = entries.get(id);
      return entry && entry.userId === userId ? entry : null;
    },
    approve(id, userId, workspaceId, now) {
      const entry = own(id, userId, workspaceId, now);
      if (entry) entry.approved = true;
      return entry;
    },
    decline(id, userId, workspaceId, now) {
      const entry = own(id, userId, workspaceId, now);
      if (entry) entries.delete(id);
      return entry;
    },
    consume(key, now, origin = "chat") {
      prune(now);
      for (const [id, entry] of entries) {
        if (sameKey(entry, key) && entry.approved && entry.origin === origin) {
          entries.delete(id);
          return true;
        }
      }
      return false;
    },
  };
}

/**
 * One store per server process (survives dev hot reloads). The key names
 * the store's shape: a new method means a new key, so a hot-reloaded server
 * never keeps an older instance without it.
 */
export function sharedConfirmationStore(): ConfirmationStore {
  const g = globalThis as { __ejadAiConfirmationsV2?: ConfirmationStore };
  g.__ejadAiConfirmationsV2 ??= createConfirmationStore();
  return g.__ejadAiConfirmationsV2;
}

export function confirmationView(entry: PendingConfirmation): ConfirmationView {
  return {
    id: entry.id,
    tool: entry.tool,
    origin: entry.origin,
    approved: entry.approved,
    expiresAt: new Date(entry.expiresAt).toISOString(),
    summary: entry.summary,
  };
}

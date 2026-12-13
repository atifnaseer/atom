// The in-app assistant's daily token budget per workspace: input + output
// tokens of every model call, against AI_DAILY_TOKEN_LIMIT. A day is a UTC
// day.
//
// Kept in this server process's memory, like the pending confirmations:
// fine for one UI server; a restart starts the day's count again.

export type TokenUsage = {
  /** Tokens the workspace used today. */
  used(workspaceId: string, now: number): number;
  /** Adds what one model call used. */
  add(workspaceId: string, tokens: number, now: number): void;
};

function day(now: number) {
  return new Date(now).toISOString().slice(0, 10);
}

export function createTokenUsage(): TokenUsage {
  const byWorkspace = new Map<string, { day: string; tokens: number }>();
  const current = (workspaceId: string, now: number) => {
    const today = day(now);
    const entry = byWorkspace.get(workspaceId);
    if (entry && entry.day === today) return entry;
    const fresh = { day: today, tokens: 0 };
    byWorkspace.set(workspaceId, fresh);
    return fresh;
  };
  return {
    used: (workspaceId, now) => current(workspaceId, now).tokens,
    add(workspaceId, tokens, now) {
      if (Number.isFinite(tokens) && tokens > 0)
        current(workspaceId, now).tokens += Math.round(tokens);
    },
  };
}

/** Tokens left today (0 when the budget is used up). */
export function tokensLeft(
  usage: TokenUsage,
  limit: number,
  workspaceId: string,
  now: number,
): number {
  return Math.max(0, limit - usage.used(workspaceId, now));
}

/** One usage store per server process (survives dev hot reloads). */
export function sharedTokenUsage(): TokenUsage {
  const g = globalThis as { __ejadAiTokenUsage?: TokenUsage };
  g.__ejadAiTokenUsage ??= createTokenUsage();
  return g.__ejadAiTokenUsage;
}

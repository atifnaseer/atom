// Server-side: limits for the AI assistant's tools. Read from the
// environment on each call so tests and restarts pick up changes.

import "server-only";

export const DEFAULT_MAX_TOOL_ROWS = 200;
/** Hard ceiling, whatever AI_MAX_TOOL_ROWS says (the reader's page cap). */
export const MAX_TOOL_ROWS_CEILING = 1000;
/** Longest time range a message tool may read. */
export const MAX_RANGE_DAYS = 31;
export const MAX_RANGE_MS = MAX_RANGE_DAYS * 24 * 3_600_000;
/** Default window when a message tool gets no time range. */
export const DEFAULT_RANGE_MS = 24 * 3_600_000;
/** Above this many message rows, a tool returns a summary instead. */
export const SUMMARY_ROW_THRESHOLD = 50;
/** Longest text value passed back to the model. */
export const MAX_TEXT_LENGTH = 200;

/** Most rows any tool returns (AI_MAX_TOOL_ROWS, 1..1000, default 200). */
export function aiMaxToolRows(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.AI_MAX_TOOL_ROWS);
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_MAX_TOOL_ROWS;
  return Math.min(raw, MAX_TOOL_ROWS_CEILING);
}

export const DEFAULT_RATE_LIMIT_PER_MINUTE = 60;
export const MAX_RATE_LIMIT_PER_MINUTE = 6000;

/** MCP requests per AI agent token per minute (AI_RATE_LIMIT_PER_MINUTE). */
export function aiRateLimitPerMinute(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.AI_RATE_LIMIT_PER_MINUTE);
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_RATE_LIMIT_PER_MINUTE;
  return Math.min(raw, MAX_RATE_LIMIT_PER_MINUTE);
}

/** The app's public base URL (EJAD_PUBLIC_URL), for links sent to agents. */
export function publicAppUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.EJAD_PUBLIC_URL?.trim() || "http://localhost:3001";
  try {
    return new URL(raw).origin;
  } catch {
    return "http://localhost:3001";
  }
}

/**
 * Browser origins allowed to call /api/mcp: the app itself plus
 * AI_MCP_ALLOWED_ORIGINS (comma separated). Never derived from the
 * request's Host header, which a DNS-rebinding page controls.
 */
export function mcpAllowedOrigins(
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const extra = (env.AI_MCP_ALLOWED_ORIGINS ?? "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)
    .flatMap((value) => {
      try {
        return [new URL(value).origin];
      } catch {
        return [];
      }
    });
  return [...new Set([publicAppUrl(env), ...extra])];
}

export const DEFAULT_DAILY_TOKEN_LIMIT = 200_000;
export const MAX_DAILY_TOKEN_LIMIT = 100_000_000;

/** Model tokens one workspace may use per UTC day (AI_DAILY_TOKEN_LIMIT). */
export function aiDailyTokenLimit(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = Number(env.AI_DAILY_TOKEN_LIMIT);
  if (!Number.isInteger(raw) || raw < 1) return DEFAULT_DAILY_TOKEN_LIMIT;
  return Math.min(raw, MAX_DAILY_TOKEN_LIMIT);
}

/** Most tool calls the in-app assistant makes for one question. */
export const ASSISTANT_MAX_TOOL_CALLS = 8;

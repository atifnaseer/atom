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

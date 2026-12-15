// The server-wide AI switch (EJAD_AI_ENABLED, Phase AI-2). On by default.
// When off, every AI item is hidden and every AI route answers 404: the
// in-app assistant and its routes, AI agents (MCP and tokens), AI
// approvals, "Explain this", Home insights and suggested questions. When
// on, each workspace's own "AI assistant enabled" switch still applies.
//
// No "server-only": proxy.ts imports it. It reads only the environment.

const OFF_VALUES = new Set(["false", "0", "off", "no"]);

/** EJAD_AI_ENABLED: unset or anything but false/0/off/no means on. */
export function aiGloballyEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const raw = env.EJAD_AI_ENABLED?.trim().toLowerCase();
  return !raw || !OFF_VALUES.has(raw);
}

/** Path prefixes of every AI API route (all answer 404 when AI is off). */
export const AI_API_PREFIXES = ["/api/ejad/ai", "/api/mcp"] as const;

/** Path prefix of the AI pages (AI agents, AI approvals, MCP requests). */
export const AI_PAGE_PREFIX = "/ai";

function under(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

export function isAiApiPath(pathname: string): boolean {
  return AI_API_PREFIXES.some((prefix) => under(pathname, prefix));
}

export function isAiPath(pathname: string): boolean {
  return isAiApiPath(pathname) || under(pathname, AI_PAGE_PREFIX);
}

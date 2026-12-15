import { NextResponse } from "next/server";
import { requireAssistant } from "@/lib/ejad/ai/assistant/server";
import {
  buildSuggestions,
  type Suggestion,
} from "@/lib/ejad/ai/assistant/suggestions";
import { runAiTool } from "@/lib/ejad/ai/tools";

/** Suggestions are rebuilt at most this often per user and workspace. */
const CACHE_MS = 2 * 60_000;
const MAX_CACHED = 500;

type Cached = { at: number; suggestions: Suggestion[] };

function cache(): Map<string, Cached> {
  const g = globalThis as { __ejadAiSuggestions?: Map<string, Cached> };
  g.__ejadAiSuggestions ??= new Map();
  return g.__ejadAiSuggestions;
}

/**
 * Suggested questions for an empty assistant chat, from the workspace's
 * real channels and measurements (list_measurements and list_connections,
 * run as the user through runAiTool, so audited like any tool call). No
 * model call, so no tokens. A command suggestion only for Operators and
 * Admins. The browser words them in the user's language.
 */
export async function GET() {
  const checked = await requireAssistant("view");
  if ("error" in checked) return checked.error;
  const { guard, token } = checked;
  const canCommand = guard.access.can.manage;
  const key = `${guard.entityId}:${guard.workspaceId}:${canCommand}`;
  const now = Date.now();
  const hit = cache().get(key);
  if (hit && now - hit.at < CACHE_MS)
    return NextResponse.json({ suggestions: hit.suggestions });

  const run = (name: string) =>
    runAiTool(
      name,
      {},
      {
        token,
        entityId: guard.entityId,
        workspaceId: guard.workspaceId,
        tokenScope: "read",
        lockWorkspace: true,
      },
    );
  const [measurements, connections] = await Promise.all([
    run("list_measurements"),
    canCommand ? run("list_connections") : Promise.resolve(null),
  ]);
  const suggestions = buildSuggestions({
    measurements: measurements.ok ? measurements.data : null,
    connections: connections?.ok ? connections.data : null,
    canCommand,
  });
  const store = cache();
  if (store.size >= MAX_CACHED) store.clear();
  store.set(key, { at: now, suggestions });
  return NextResponse.json({ suggestions });
}

import { NextResponse } from "next/server";
import { sharedTokenUsage, tokensLeft } from "@/lib/ejad/ai/assistant/budget";
import {
  generateInsights,
  type InsightsEntry,
  isFresh,
  mayRefresh,
  sharedInsightsStore,
} from "@/lib/ejad/ai/assistant/insights";
import {
  type AssistantGuarded,
  requireAssistant,
} from "@/lib/ejad/ai/assistant/server";
import { aiDailyTokenLimit } from "@/lib/ejad/ai/config";
import { getAiProvider } from "@/lib/ejad/ai/provider";
import { runAiTool } from "@/lib/ejad/ai/tools";
import {
  ASSISTANT_QUESTION_TOOL,
  createAuditSink,
} from "@/lib/ejad/ai/tools/audit";
import { graphqlWithToken } from "@/lib/ejad/ai/tools/graphql";

export const dynamic = "force-dynamic";

const GENERATE_TIMEOUT_MS = 90_000;

type Ready = Exclude<AssistantGuarded, { error: Response }>;

/** What the Home card shows. Never tool data or the prompt. */
function answer(entry: InsightsEntry | undefined, canRefresh: boolean) {
  if (!entry) return NextResponse.json({ state: "none", canRefresh });
  if (entry.status === "failed")
    return NextResponse.json({
      state: entry.code === "BUDGET_EXHAUSTED" ? "budget" : "failed",
      generatedAt: new Date(entry.generatedAt).toISOString(),
      canRefresh,
    });
  return NextResponse.json({
    state: "ready",
    generatedAt: new Date(entry.generatedAt).toISOString(),
    insights: entry.insights,
    canRefresh,
  });
}

/**
 * Generates the workspace's insights once (concurrent callers share it),
 * as the user: the tools run with their own token, the model call counts
 * against the workspace's daily budget, and one `assistant_question` audit
 * row records the tool calls and tokens (never the text).
 */
async function generate({ guard, token }: Ready): Promise<InsightsEntry> {
  const store = sharedInsightsStore();
  const usage = sharedTokenUsage();
  const limit = aiDailyTokenLimit();
  const workspaceId = guard.workspaceId;
  const left = () => tokensLeft(usage, limit, workspaceId, Date.now());
  const audit = createAuditSink(graphqlWithToken(token));
  if (left() <= 0) {
    await audit({
      userId: guard.entityId,
      tool: ASSISTANT_QUESTION_TOOL,
      workspaceId,
      targetIds: [],
      ok: false,
      errorCode: "BUDGET_EXHAUSTED",
      question: { toolCalls: 0, tokens: 0 },
    }).catch(() => "none");
    // Not cached: the note goes away as soon as the budget allows.
    return {
      status: "failed",
      generatedAt: Date.now(),
      code: "BUDGET_EXHAUSTED",
    };
  }
  return store.once(workspaceId, async () => {
    const signal = AbortSignal.timeout(GENERATE_TIMEOUT_MS);
    let outcome: Awaited<ReturnType<typeof generateInsights>>;
    try {
      outcome = await generateInsights({
        provider: getAiProvider(),
        runTool: (name, input) =>
          runAiTool(name, input, {
            token,
            entityId: guard.entityId,
            workspaceId,
            tokenScope: "read",
            presentation: true,
            lockWorkspace: true,
            signal,
          }),
        now: () => Date.now(),
        tokensLeft: left,
        spend: (tokens) => usage.add(workspaceId, tokens, Date.now()),
        signal,
      });
    } catch {
      outcome = {
        entry: { status: "failed", generatedAt: Date.now(), code: "INTERNAL" },
        toolCalls: 0,
        tokens: 0,
      };
    }
    const { entry } = outcome;
    await audit({
      userId: guard.entityId,
      tool: ASSISTANT_QUESTION_TOOL,
      workspaceId,
      targetIds: [],
      ok: entry.status === "ok",
      errorCode: entry.status === "ok" ? null : entry.code,
      question: { toolCalls: outcome.toolCalls, tokens: outcome.tokens },
    }).catch(() => "none");
    return entry;
  });
}

/**
 * The selected workspace's AI insights for the Home card: the cached ones
 * while fresh (6 hours), otherwise generated now. Viewers may read them;
 * `canRefresh` is true for Operators and Admins.
 */
export async function GET() {
  const checked = await requireAssistant("view");
  if ("error" in checked) return checked.error;
  const canRefresh = checked.guard.access.can.manage;
  const cached = sharedInsightsStore().get(checked.guard.workspaceId);
  if (isFresh(cached, Date.now())) return answer(cached, canRefresh);
  return answer(await generate(checked), canRefresh);
}

/** Refresh (Operators and Admins): regenerates, at most every 2 minutes. */
export async function POST() {
  const checked = await requireAssistant("manage");
  if ("error" in checked) return checked.error;
  const cached = sharedInsightsStore().get(checked.guard.workspaceId);
  if (!mayRefresh(cached, Date.now())) return answer(cached, true);
  return answer(await generate(checked), true);
}

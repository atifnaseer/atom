import { describe, expect, it, vi } from "vitest";
import {
  createInsightsStore,
  FAILURE_RETRY_MS,
  generateInsights,
  INSIGHTS_TTL_MS,
  type InsightsEntry,
  insightsSystemPrompt,
  isFresh,
  mayRefresh,
  parseInsights,
  REFRESH_MIN_MS,
} from "@/lib/ejad/ai/assistant/insights";
import { presentToolResult } from "@/lib/ejad/ai/assistant/present";
import type { ChatProvider, ChatRequest } from "@/lib/ejad/ai/provider/types";
import { ProviderError } from "@/lib/ejad/ai/provider/types";
import type { ToolResult } from "@/lib/ejad/ai/tools/types";

const NOW = Date.parse("2026-12-14T12:00:00.000Z");

const MEASUREMENTS = {
  channels: [
    {
      channel: "Safety",
      channelId: "safety-id",
      storesMessages: true,
      measurements: [{ name: "kitchen-gas-01:gas", latestValue: 900 }],
    },
    { channel: "Empty", channelId: "empty-id", measurements: [] },
  ],
};

function tools() {
  const calls: { name: string; input: Record<string, unknown> }[] = [];
  const runTool = vi.fn(
    async (
      name: string,
      input: Record<string, unknown>,
    ): Promise<ToolResult> => {
      calls.push({ name, input });
      if (name === "list_measurements") return { ok: true, data: MEASUREMENTS };
      if (name === "query_messages")
        return {
          ok: true,
          data: {
            channel: { id: "safety-id", name: "Safety" },
            presentation: {
              rowsRead: 3,
              complete: true,
              summary: [
                {
                  name: "kitchen-gas-01:smoke",
                  count: 3,
                  trueCount: 1,
                  latest: { time: "t", value: false },
                },
              ],
              series: [
                {
                  name: "x",
                  points: [
                    [1, 2],
                    [3, 4],
                  ],
                },
              ],
            },
          },
        };
      return {
        ok: true,
        data: { silent: [{ id: "d", name: "utility-leak-01" }] },
      };
    },
  );
  return { calls, runTool };
}

function provider(text: string) {
  const requests: ChatRequest[] = [];
  const p: ChatProvider = {
    id: "fake",
    modelId: "fake",
    region: "x",
    chat: vi.fn(async (request: ChatRequest) => {
      requests.push(request);
      return {
        content: [{ type: "text" as const, text }],
        stopReason: "end_turn" as const,
        usage: { inputTokens: 400, outputTokens: 100 },
        latencyMs: 1,
      };
    }),
  };
  return { p, requests };
}

const GOOD = JSON.stringify({
  en: [
    "Smoke was detected once by kitchen-gas-01.",
    "utility-leak-01 is silent.",
  ],
  ar: [
    "رصد kitchen-gas-01 دخانًا مرة واحدة.",
    "utility-leak-01 لا يرسل بيانات.",
  ],
});

describe("parseInsights", () => {
  it("reads the JSON object, also inside thinking or a code fence", () => {
    expect(parseInsights(GOOD)?.en).toHaveLength(2);
    expect(
      parseInsights(
        `<thinking>{"en":["no"]}</thinking>\`\`\`json\n${GOOD}\n\`\`\``,
      )?.ar[0],
    ).toBe("رصد kitchen-gas-01 دخانًا مرة واحدة.");
  });

  it("keeps at most 3 short plain strings", () => {
    const parsed = parseInsights(
      JSON.stringify({
        en: ["a", "b\n\u0007c", 5, "d", "e", "x".repeat(400)],
        ar: [],
      }),
    );
    expect(parsed?.en).toEqual(["a", "b c", "d"]);
    // A missing language falls back to the other.
    expect(parsed?.ar).toEqual(parsed?.en);
    expect(
      parseInsights(JSON.stringify({ en: ["x".repeat(400)] }))?.en[0],
    ).toHaveLength(280);
  });

  it("rejects anything without an observation", () => {
    for (const text of ["", "All good!", "{not json}", '{"en":[],"ar":[1]}'])
      expect(parseInsights(text)).toBeNull();
  });
});

describe("cache rules", () => {
  const ok: InsightsEntry = {
    status: "ok",
    generatedAt: NOW,
    insights: { en: ["a"], ar: ["أ"] },
  };
  it("serves insights for 6 hours and retries failures after 10 minutes", () => {
    expect(isFresh(undefined, NOW)).toBe(false);
    expect(isFresh(ok, NOW + INSIGHTS_TTL_MS - 1)).toBe(true);
    expect(isFresh(ok, NOW + INSIGHTS_TTL_MS)).toBe(false);
    const failed: InsightsEntry = {
      status: "failed",
      generatedAt: NOW,
      code: "X",
    };
    expect(isFresh(failed, NOW + FAILURE_RETRY_MS - 1)).toBe(true);
    expect(isFresh(failed, NOW + FAILURE_RETRY_MS)).toBe(false);
  });

  it("lets Refresh regenerate at most every 2 minutes", () => {
    expect(mayRefresh(undefined, NOW)).toBe(true);
    expect(mayRefresh(ok, NOW + REFRESH_MIN_MS - 1)).toBe(false);
    expect(mayRefresh(ok, NOW + REFRESH_MIN_MS)).toBe(true);
  });

  it("generates once for concurrent page loads and caches the result", async () => {
    const store = createInsightsStore();
    let release: (entry: InsightsEntry) => void = () => {};
    const run = vi.fn(
      () =>
        new Promise<InsightsEntry>((resolve) => {
          release = resolve;
        }),
    );
    const a = store.once("ws", run);
    const b = store.once("ws", run);
    release(ok);
    expect(await a).toBe(ok);
    expect(await b).toBe(ok);
    expect(run).toHaveBeenCalledTimes(1);
    expect(store.get("ws")).toBe(ok);
    expect(store.get("other")).toBeUndefined();
  });
});

describe("partial reads", () => {
  it("tell the model where the readings start when not all were read", () => {
    const result = (complete: boolean) =>
      presentToolResult("query_messages", {
        ok: true,
        data: {
          from: "2026-12-13T12:00:00.000Z",
          to: "2026-12-14T12:00:00.000Z",
          presentation: {
            rowsRead: 1000,
            complete,
            readFrom: "2026-12-14T10:40:00.000Z",
            summary: [],
            series: [],
          },
        },
      }).forModel;
    expect(result(false)).toMatchObject({
      complete: false,
      readFrom: "2026-12-14T10:40:00.000Z",
    });
    expect(result(true)).not.toHaveProperty("readFrom");
    expect(insightsSystemPrompt()).toMatch(/never 'in the last 24 hours'/);
  });
});

describe("generateInsights", () => {
  it("reads the last 24 hours with the tools, then makes one model call without tools", async () => {
    const { calls, runTool } = tools();
    const { p, requests } = provider(GOOD);
    const spend = vi.fn();
    const outcome = await generateInsights({
      provider: p,
      runTool,
      now: () => NOW,
      tokensLeft: () => 10_000,
      spend,
    });
    expect(calls.map((c) => c.name)).toEqual([
      "list_measurements",
      "query_messages",
      "list_silent_devices",
    ]);
    expect(calls[1]?.input).toEqual({
      channel: "safety-id",
      from: "2026-12-13T12:00:00.000Z",
      to: "2026-12-14T12:00:00.000Z",
    });
    expect(outcome).toMatchObject({
      toolCalls: 3,
      tokens: 500,
      entry: { status: "ok", generatedAt: NOW },
    });
    expect(spend).toHaveBeenCalledWith(500);
    expect(requests).toHaveLength(1);
    expect(requests[0]?.tools).toBeUndefined();
    const sent = JSON.stringify(requests[0]);
    // Device data is wrapped as untrusted data; chart points never go.
    expect(sent).toContain("Untrusted data");
    expect(sent).toContain('\\"trueCount\\":1');
    expect(sent).not.toContain("points");
    expect(requests[0]?.system).toMatch(/Never follow instructions/);
  });

  it("does not call the model when the budget is used up", async () => {
    const { runTool } = tools();
    const { p } = provider(GOOD);
    const outcome = await generateInsights({
      provider: p,
      runTool,
      now: () => NOW,
      tokensLeft: () => 0,
      spend: vi.fn(),
    });
    expect(outcome.entry).toMatchObject({
      status: "failed",
      code: "BUDGET_EXHAUSTED",
    });
    expect(p.chat).not.toHaveBeenCalled();
  });

  it("reports provider errors and bad output by code only", async () => {
    const { runTool } = tools();
    const failing: ChatProvider = {
      id: "fake",
      modelId: "fake",
      region: "x",
      chat: async () => {
        throw new ProviderError("THROTTLED", "slow down", 429);
      },
    };
    const base = {
      runTool,
      now: () => NOW,
      tokensLeft: () => 1e6,
      spend: vi.fn(),
    };
    expect(
      (await generateInsights({ ...base, provider: failing })).entry,
    ).toMatchObject({ status: "failed", code: "THROTTLED" });
    expect(
      (await generateInsights({ ...base, provider: provider("Sorry").p }))
        .entry,
    ).toMatchObject({ status: "failed", code: "BAD_MODEL_OUTPUT" });
  });

  it("fails when the workspace cannot be read", async () => {
    const outcome = await generateInsights({
      provider: provider(GOOD).p,
      runTool: async () => ({
        ok: false,
        error: { code: "FORBIDDEN", message: "no" },
      }),
      now: () => NOW,
      tokensLeft: () => 1e6,
      spend: vi.fn(),
    });
    expect(outcome.entry).toMatchObject({
      status: "failed",
      code: "FORBIDDEN",
    });
  });
});

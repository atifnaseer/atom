// The tools layer as the in-app assistant (Phase A3) uses it: workspace
// lock, the stored request a chat approval sends, presentation data, and
// the per-question audit row.

import { describe, expect, it, vi } from "vitest";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import {
  CH1,
  CH2,
  createWorld,
  DEV1,
  DEV2,
  DEV3,
  leakedSecrets,
  NOW,
  OTHER_WS,
  USER,
  WS,
} from "@/lib/ejad/ai/tools/fake-world.test-helper";
import {
  chartSeries,
  readingAge,
  summarizeMessages,
} from "@/lib/ejad/ai/tools/helpers";
import { runTool } from "@/lib/ejad/ai/tools/runner";
import type { ReaderMessage } from "@/lib/ejad/messages";

function chatWorld(
  role: "admin" | "viewer" = "admin",
  messages?: ReaderMessage[],
) {
  const world = createWorld({ role, tokenScope: "write", messages });
  world.ctx.presentation = true;
  world.ctx.lockWorkspace = true;
  return world;
}

describe("assistant mode", () => {
  it("keeps every call to the selected workspace", async () => {
    const world = chatWorld();
    const result = await runTool(
      "list_channels",
      { workspace_id: OTHER_WS },
      world.ctx,
      world.deps,
    );
    expect(result.ok ? null : result.error.code).toBe("WORKSPACE_NOT_ALLOWED");
    const same = await runTool(
      "list_channels",
      { workspace_id: WS },
      world.ctx,
      world.deps,
    );
    expect(same.ok).toBe(true);
  });

  it("stores the request a chat approval sends, without confirm", async () => {
    const world = chatWorld();
    const asked = await runTool(
      "send_command",
      { channel: CH2, device: DEV1, payload: [{ n: "relay", vb: true }] },
      world.ctx,
      world.deps,
    );
    if (asked.ok || !asked.confirmation) throw new Error("expected a card");
    expect(world.posts).toHaveLength(0);
    const entry = world.deps.confirmations.get(
      asked.confirmation.id,
      USER,
      WS,
      NOW,
    );
    expect(entry?.origin).toBe("chat");
    expect(entry?.request).toEqual({
      channel: CH2,
      device: DEV1,
      payload: [{ n: "relay", vb: true }],
      workspace_id: WS,
    });
    expect(
      world.deps.confirmations.list(USER, WS, NOW).map((e) => e.id),
    ).toEqual([asked.confirmation.id]);
    expect(world.deps.confirmations.list(USER, OTHER_WS, NOW)).toEqual([]);

    // Approved by the user, the stored request sends exactly once.
    world.deps.confirmations.approve(asked.confirmation.id, USER, WS, NOW);
    const sent = await runTool(
      "send_command",
      { ...entry?.request, confirm: true },
      world.ctx,
      world.deps,
    );
    expect(sent.ok).toBe(true);
    expect(world.posts).toHaveLength(1);
    const again = await runTool(
      "send_command",
      { ...entry?.request, confirm: true },
      world.ctx,
      world.deps,
    );
    expect(again.ok).toBe(false);
    expect(world.posts).toHaveLength(1);
  });

  it("refuses a viewer's command without a card", async () => {
    const world = chatWorld("viewer");
    const result = await runTool(
      "send_command",
      { channel: CH2, device: DEV1, payload: [{ n: "relay", vb: true }] },
      world.ctx,
      world.deps,
    );
    expect(result.ok ? null : result.error.code).toBe("FORBIDDEN");
    expect(result.ok || result.confirmation).toBeFalsy();
  });

  it("adds a summary and chart series in presentation mode, reading a full page", async () => {
    const messages: ReaderMessage[] = Array.from({ length: 120 }, (_, i) => ({
      name: "bedroom-climate-01:temperature",
      unit: "Cel",
      value: 20 + (i % 5),
      publisher: DEV1,
      time: (NOW - (i + 1) * 30_000) * 1e6,
    }));
    const world = chatWorld("viewer", messages);
    const result = await runTool(
      "query_messages",
      {
        channel: CH1,
        name: "bedroom-climate-01:temperature",
        from: new Date(NOW - 3_600_000).toISOString(),
      },
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    const data = result.data as {
      presentation: {
        rowsRead: number;
        summary: { count: number; avg: number }[];
        series: { points: unknown[] }[];
      };
    };
    expect(world.readMessages.mock.calls[0][0].params.get("limit")).toBe(
      "1000",
    );
    expect(data.presentation.rowsRead).toBe(120);
    expect(data.presentation.summary[0].count).toBe(120);
    expect(data.presentation.summary[0].avg).toBe(22);
    expect(data.presentation.series[0].points.length).toBeLessThanOrEqual(60);
    expect(leakedSecrets(result)).toEqual([]);
  });

  it("buckets chart points and keeps them in time order", () => {
    const messages: ReaderMessage[] = Array.from({ length: 200 }, (_, i) => ({
      name: "power",
      value: i,
      time: (NOW - 200_000 + i * 1000) * 1e6,
    }));
    const [series] = chartSeries(messages, NOW - 200_000, NOW, 6, 20);
    expect(series.points).toHaveLength(20);
    const times = series.points.map(([t]) => t);
    expect([...times].sort((a, b) => a - b)).toEqual(times);
    expect(series.points[0][1]).toBeCloseTo(4.5);
  });
});

describe("assistant question audit", () => {
  it("records tool calls and tokens, never text", async () => {
    const gql = vi.fn(async () => ({ recordAiToolCall: true }));
    const sink = createAuditSink(gql as never, () => {});
    await sink({
      userId: USER,
      tool: "assistant_question",
      workspaceId: WS,
      targetIds: [],
      ok: true,
      errorCode: null,
      question: { toolCalls: 3, tokens: 4210.4 },
    });
    const input = (
      gql.mock.calls[0] as unknown as [{ variables: { input: unknown } }]
    )[0].variables.input;
    expect(input).toEqual({
      tenantId: WS,
      tool: "assistant_question",
      targetIds: [],
      ok: true,
      source: "chat",
      toolCallCount: 3,
      tokenCount: 4210,
    });
  });

  it("logs the counts when Atom refuses", async () => {
    const lines: string[] = [];
    const sink = createAuditSink(
      vi.fn(async () => {
        throw new Error("down");
      }) as never,
      (line) => lines.push(line),
    );
    const outcome = await sink({
      userId: USER,
      tool: "assistant_question",
      workspaceId: WS,
      targetIds: [],
      ok: false,
      errorCode: "BUDGET_EXHAUSTED",
      question: { toolCalls: 0, tokens: 0 },
    });
    expect(outcome).toBe("log");
    expect(JSON.parse(lines[0])).toMatchObject({
      event_kind: "ai.assistant_question",
      tool_calls: 0,
      tokens: 0,
      error_code: "BUDGET_EXHAUSTED",
    });
  });
});

describe("list_measurements", () => {
  it("lists each storing channel's measurement names with the latest value", async () => {
    const world = chatWorld("viewer");
    const result = await runTool(
      "list_measurements",
      {},
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    const data = result.data as {
      channels: {
        channel: string;
        channelId: string;
        measurements: { name: string; latestValue: unknown }[];
      }[];
    };
    // Only "Cold room" stores messages in the fake world.
    expect(data.channels.map((c) => c.channelId)).toEqual([CH1]);
    expect(data.channels[0].measurements.map((m) => m.name).sort()).toEqual([
      "humidity",
      "status",
      "temperature",
    ]);
    expect(
      data.channels[0].measurements.find((m) => m.name === "temperature")
        ?.latestValue,
    ).toBe(4.2);
    expect(leakedSecrets(result)).toEqual([]);
    expect(world.audits.at(-1)).toMatchObject({
      tool: "list_measurements",
      ok: true,
      targetIds: [CH1],
    });
  });
});

describe("list_measurements for one device", () => {
  const run = async (device: string) => {
    const world = chatWorld("viewer");
    const result = await runTool(
      "list_measurements",
      { device },
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    return {
      world,
      data: result.data as {
        device: { id: string };
        channels: { channelId: string; measurements: { name: string }[] }[];
      },
    };
  };

  it("reads only what the device published (Explain this on a device)", async () => {
    const { world, data } = await run(DEV1);
    expect(data.device.id).toBe(DEV1);
    expect(data.channels.map((c) => c.channelId)).toEqual([CH1]);
    expect(data.channels[0].measurements).toHaveLength(3);
    const params = world.readMessages.mock.calls.map(
      ([args]) => (args as { params: URLSearchParams }).params,
    );
    expect(params.every((p) => p.get("publisher") === DEV1)).toBe(true);
  });

  it("leaves out channels without the device's readings", async () => {
    const { data } = await run(DEV2);
    expect(data.device.id).toBe(DEV2);
    expect(data.channels).toEqual([]);
  });
});

describe("send_command sender", () => {
  const ASK = { channel: CH2, payload: [{ n: "relay", vb: true }] };

  it("never uses a subscribe-only device as the sender (the living-plug-01 case)", async () => {
    const world = chatWorld();
    // DEV2 only subscribes on CH2, like the plug on Commands.
    const result = await runTool(
      "send_command",
      { ...ASK, device: DEV2 },
      world.ctx,
      world.deps,
    );
    expect(result.ok ? null : result.error.code).toBe("NOT_A_PUBLISHER");
    if (!result.ok) expect(result.error.message).toContain("cold-room-1");
    expect(result.ok || result.confirmation).toBeFalsy();
    expect(world.deps.confirmations.list(USER, WS, NOW)).toEqual([]);
    expect(world.posts).toHaveLength(0);
  });

  it("uses the channel's only publisher when no device is named, and Approve replays it", async () => {
    const world = chatWorld();
    const asked = await runTool("send_command", ASK, world.ctx, world.deps);
    if (asked.ok || !asked.confirmation) throw new Error("expected a card");
    expect(asked.confirmation.summary).toMatchObject({
      device: { id: DEV1, name: "cold-room-1" },
      channel: { id: CH2 },
    });
    const entry = world.deps.confirmations.get(
      asked.confirmation.id,
      USER,
      WS,
      NOW,
    );
    expect(entry?.request).toEqual({
      channel: CH2,
      device: DEV1,
      payload: ASK.payload,
      workspace_id: WS,
    });
  });

  it("asks which sender when several devices publish", async () => {
    const world = createWorld({
      role: "admin",
      tokenScope: "write",
      connections: [
        { deviceId: DEV1, channelId: CH2, actions: ["publish"] },
        { deviceId: DEV3, channelId: CH2, actions: ["publish", "subscribe"] },
      ],
    });
    world.ctx.lockWorkspace = true;
    const result = await runTool("send_command", ASK, world.ctx, world.deps);
    expect(result.ok ? null : result.error.code).toBe("SENDER_REQUIRED");
    if (!result.ok) {
      expect(result.error.message).toContain("cold-room-1");
      expect(result.error.message).toContain("old-meter");
    }
    // Naming one of them works.
    const named = await runTool(
      "send_command",
      { ...ASK, device: "old-meter" },
      world.ctx,
      world.deps,
    );
    expect(named.ok ? null : named.error.code).toBe("CONFIRMATION_REQUIRED");
  });
});

describe("list_connections", () => {
  it("shows who publishes and subscribes, also filtered by device", async () => {
    const world = chatWorld("viewer");
    const all = await runTool("list_connections", {}, world.ctx, world.deps);
    if (!all.ok) throw new Error(JSON.stringify(all));
    const commands = (
      all.data as {
        channels: {
          channelId: string;
          publishers: { name: string }[];
          subscribers: { name: string }[];
        }[];
      }
    ).channels.find((c) => c.channelId === CH2);
    expect(commands?.publishers.map((d) => d.name)).toEqual(["cold-room-1"]);
    expect(commands?.subscribers.map((d) => d.name)).toEqual(["cold-room-2"]);

    const forPlug = await runTool(
      "list_connections",
      { device: "cold-room-2" },
      world.ctx,
      world.deps,
    );
    if (!forPlug.ok) throw new Error(JSON.stringify(forPlug));
    expect(forPlug.data).toMatchObject({
      device: { id: DEV2 },
      subscribesOn: [
        { channelId: CH2, commandSenders: [{ id: DEV1, name: "cold-room-1" }] },
      ],
      publishesOn: [],
    });
    // Stated as data: a commanded device's quiet periods are expected.
    expect((forPlug.data as { reporting: string }).reporting).toMatch(
      /^commanded:/,
    );
    const forSender = await runTool(
      "list_connections",
      { device: "cold-room-1" },
      world.ctx,
      world.deps,
    );
    if (!forSender.ok) throw new Error(JSON.stringify(forSender));
    expect((forSender.data as { reporting: string }).reporting).toMatch(
      /^own:/,
    );
  });
});

describe("readings and the device that published them", () => {
  const HOUR = 3_600_000;
  // Two devices on one channel, same measurement name: a busy meter that
  // went quiet 2 h ago and a plug that last reported 3 days ago.
  const shared: ReaderMessage[] = [
    {
      name: "power",
      unit: "W",
      value: 2225.4,
      publisher: DEV1,
      time: (NOW - 2 * HOUR) * 1e6,
    },
    {
      name: "power",
      unit: "W",
      value: 5,
      publisher: DEV2,
      time: (NOW - 72 * HOUR) * 1e6,
    },
  ];
  type Row = {
    name: string;
    device: string | null;
    latestValue: unknown;
    ago?: string;
    minutesAgo?: number;
  };
  const rowsOf = (data: unknown) =>
    (data as { channels: { measurements: Row[] }[] }).channels.flatMap(
      (c) => c.measurements,
    );

  it("lists one row per device, named with its publisher", async () => {
    const world = chatWorld("viewer", shared);
    const result = await runTool(
      "list_measurements",
      {},
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    const rows = rowsOf(result.data).sort((a, b) =>
      String(a.device).localeCompare(String(b.device)),
    );
    expect(rows).toMatchObject([
      { name: "power", device: "cold-room-1", latestValue: 2225.4 },
      { name: "power", device: "cold-room-2", latestValue: 5 },
    ]);
  });

  it("never gives another device's reading for one device", async () => {
    const world = chatWorld("viewer", shared);
    // Even if the reader ignored the publisher filter.
    world.readMessages.mockImplementation(async () => ({
      total: shared.length,
      offset: 0,
      limit: 100,
      messages: shared,
    }));
    const result = await runTool(
      "list_measurements",
      { device: DEV2 },
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    expect(rowsOf(result.data)).toMatchObject([
      { device: "cold-room-2", latestValue: 5 },
    ]);
  });

  it("says how long ago each latest reading was", async () => {
    const world = chatWorld("viewer", shared);
    const result = await runTool(
      "list_measurements",
      {},
      world.ctx,
      world.deps,
    );
    if (!result.ok) throw new Error(JSON.stringify(result));
    const byDevice = Object.fromEntries(
      rowsOf(result.data).map((r) => [r.device, r]),
    );
    expect(byDevice["cold-room-1"]).toMatchObject({
      ago: "2 h ago",
      minutesAgo: 120,
    });
    expect(byDevice["cold-room-2"]).toMatchObject({
      ago: "3 days ago",
      minutesAgo: 72 * 60,
    });
    const latest = await runTool(
      "get_latest_values",
      { channel: CH1 },
      world.ctx,
      world.deps,
    );
    if (!latest.ok) throw new Error(JSON.stringify(latest));
    expect(
      (latest.data as { values: { publisher: string; ago: string }[] }).values,
    ).toHaveLength(2);
    expect(summarizeMessages(shared, NOW)[0]).toMatchObject({
      ago: "2 h ago",
      minutesAgo: 120,
    });
  });

  it("words ages from minutes to days", () => {
    const at = (ms: number) => new Date(NOW - ms).toISOString();
    expect(readingAge(at(20_000), NOW)).toEqual({
      ago: "less than a minute ago",
      minutesAgo: 0,
    });
    expect(readingAge(at(14 * 60_000), NOW).ago).toBe("14 min ago");
    expect(readingAge(at(131 * 60_000), NOW).ago).toBe("2 h 11 min ago");
    expect(readingAge(null, NOW)).toEqual({});
  });
});

import { describe, expect, it } from "vitest";
import {
  gaugeRange,
  matchMeasurement,
} from "@/lib/ejad/ai/tools/dashboard-tool";
import {
  CH1,
  CH2,
  createWorld,
  DEV1,
  NOW,
  USER,
  WS,
} from "@/lib/ejad/ai/tools/fake-world.test-helper";
import { runTool } from "@/lib/ejad/ai/tools/runner";
import type { ToolResult } from "@/lib/ejad/ai/tools/types";
import { parseWidget } from "@/lib/ejad/dashboards";

function ok(result: ToolResult) {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.data as Record<string, unknown> & {
    draftId: string;
    layout: Record<string, unknown>[];
    changes: Record<string, unknown>[];
    skipped: { code: string }[];
  };
}

const code = (result: ToolResult) => (result.ok ? null : result.error.code);

describe("propose_dashboard", () => {
  it("drafts a dashboard from real channels and measurements only", async () => {
    const world = createWorld({ role: "operator" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        {
          title: "Cold rooms",
          widgets: [
            {
              type: "line",
              channel: "Cold room",
              measurements: ["temperature"],
            },
            { type: "gauge", channel: CH1, measurements: ["humidity"] },
            {
              type: "value",
              channel: CH1,
              measurements: ["temperature"],
              thresholds: [{ value: 8, color: "critical" }],
            },
            { type: "device_status" },
          ],
        },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.mode).toBe("create");
    expect(data.canSave).toBe(true);
    expect(data.layout).toHaveLength(4);
    // Every widget is in the Phase 7 format.
    for (const widget of data.layout)
      expect(parseWidget(widget)).not.toBeNull();
    expect(data.layout[1]).toMatchObject({ type: "gauge", min: 0, max: 100 });
    // Nothing saved: no Atom mutation, only the in-memory draft.
    expect(world.queries.some((q) => /Create|Update/.test(q))).toBe(false);
    const draft = world.deps.drafts?.get(data.draftId, USER, WS, NOW);
    expect(draft?.layout).toHaveLength(4);
  });

  it("never invents a measurement or uses a channel without storage", async () => {
    const world = createWorld({ role: "admin" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        {
          title: "Mixed",
          widgets: [
            { type: "line", channel: CH1, measurements: ["temperature"] },
            { type: "gauge", channel: CH1, measurements: ["pressure"] },
            { type: "table", channel: CH2 },
            { type: "line", channel: "No such channel", measurements: ["x"] },
          ],
        },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.layout).toHaveLength(1);
    expect(data.skipped.map((s) => s.code)).toEqual([
      "UNKNOWN_MEASUREMENT",
      "CHANNEL_NOT_STORED",
      "NOT_FOUND",
    ]);

    const none = await runTool(
      "propose_dashboard",
      {
        title: "Nothing",
        widgets: [{ type: "value", channel: CH1, measurements: ["pressure"] }],
      },
      world.ctx,
      world.deps,
    );
    expect(code(none)).toBe("NO_VALID_WIDGETS");
    expect(none.ok ? "" : none.error.message).toMatch(/humidity/);
  });

  it("drafts a change to an existing dashboard with the list of changes", async () => {
    const world = createWorld({ role: "admin" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        {
          dashboard: "Cold chain",
          widgets: [
            { type: "gauge", channel: CH1, measurements: ["humidity"] },
          ],
        },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.mode).toBe("update");
    expect(data.dashboard).toEqual({ id: "d1", name: "Cold chain" });
    expect(data.changes).toEqual([
      {
        op: "add",
        type: "gauge",
        title: "humidity",
        channel: "Cold room",
        measurements: ["humidity"],
      },
    ]);
  });

  it("treats a new dashboard titled like an existing one as a change", async () => {
    const world = createWorld({ role: "operator" });
    const first = ok(
      await runTool(
        "propose_dashboard",
        {
          dashboard: "Cold chain",
          widgets: [{ type: "device_status" }],
        },
        world.ctx,
        world.deps,
      ),
    );
    const byTitle = ok(
      await runTool(
        "propose_dashboard",
        {
          title: "cold CHAIN",
          widgets: [{ type: "device_status" }],
        },
        world.ctx,
        world.deps,
      ),
    );
    expect(byTitle.mode).toBe("update");
    expect(byTitle.dashboard).toEqual(first.dashboard);
  });

  it("needs a title for a new dashboard", async () => {
    const world = createWorld({ role: "admin" });
    const result = await runTool(
      "propose_dashboard",
      { widgets: [{ type: "device_status" }] },
      world.ctx,
      world.deps,
    );
    expect(code(result)).toBe("BAD_REQUEST");
  });

  it("lets a viewer see a draft but marks it as not savable", async () => {
    const world = createWorld({ role: "viewer" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        { title: "Mine", widgets: [{ type: "device_status" }] },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.canSave).toBe(false);
  });
});

describe("matchMeasurement", () => {
  const names = [
    "bedroom-climate-01:humidity",
    "bedroom-climate-01:temperature",
    "kitchen-climate-01:humidity",
  ];
  it("maps to a stored name, never a new one", () => {
    expect(matchMeasurement("bedroom-climate-01:humidity", names)).toBe(
      "bedroom-climate-01:humidity",
    );
    expect(matchMeasurement("Bedroom-Climate-01:Temperature", names)).toBe(
      "bedroom-climate-01:temperature",
    );
    expect(matchMeasurement("temperature", names)).toBe(
      "bedroom-climate-01:temperature",
    );
    // Ambiguous or unknown: no match.
    expect(matchMeasurement("humidity", names)).toBeNull();
    expect(matchMeasurement("pressure", names)).toBeNull();
  });
});

describe("gaugeRange", () => {
  it("uses 0-100 for percentages and a padded range otherwise", () => {
    expect(gaugeRange("%RH", 40, 60)).toEqual({ min: 0, max: 100 });
    const r = gaugeRange("Cel", 20, 24);
    expect(r.min).toBeLessThanOrEqual(20);
    expect(r.max).toBeGreaterThanOrEqual(24);
    expect(r.min).toBeGreaterThanOrEqual(0);
  });
});

describe("propose_dashboard for groups", () => {
  it("shows yes/no readings as value widgets, never charts or gauges", async () => {
    const reading = (name: string, extra: Record<string, unknown>) => ({
      name,
      publisher: DEV1,
      time: (NOW - 60_000) * 1e6,
      ...extra,
    });
    const world = createWorld({
      role: "operator",
      messages: [
        reading("water_leak", { bool_value: false }),
        reading("door_open", { bool_value: true }),
        reading("temperature", { unit: "Cel", value: 4.2 }),
      ],
    });
    const data = ok(
      await runTool(
        "propose_dashboard",
        {
          title: "Utilities",
          widgets: [
            {
              type: "line",
              channel: CH1,
              measurements: ["temperature", "water_leak"],
            },
            { type: "gauge", channel: CH1, measurements: ["door_open"] },
          ],
        },
        world.ctx,
        world.deps,
      ),
    );
    const types = data.layout.map(
      (w) => `${w.type}:${w.name ?? (w.names as string[]).join("+")}`,
    );
    expect(types).toEqual([
      "line:temperature",
      "value:water_leak",
      "value:door_open",
    ]);
    for (const widget of data.layout)
      expect(parseWidget(widget)).not.toBeNull();
    expect(data.adjusted).toHaveLength(2);
    const auto = ok(
      await runTool(
        "propose_dashboard",
        { groups: ["Cold rooms"] },
        world.ctx,
        world.deps,
      ),
    );
    expect(auto.layout.map((w) => `${w.type}:${w.name ?? ""}`)).toEqual([
      "line:",
      "value:door_open",
      "value:temperature",
      "value:water_leak",
    ]);
    expect(auto.layout[0]).toMatchObject({ names: ["temperature"] });
  });

  it("builds widgets from what the group's devices really store", async () => {
    const world = createWorld({ role: "admin" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        { groups: ["Cold rooms"] },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.title).toBe("Cold rooms");
    const types = data.layout.map((w) => `${w.type}:${w.name ?? ""}`);
    // cold-room-1 stores temperature (Cel), humidity (%RH) and a status text.
    expect(types).toEqual(["line:", "gauge:humidity", "value:temperature"]);
    expect(data.layout[0]).toMatchObject({
      names: ["humidity", "temperature"],
      channelId: CH1,
    });
    for (const widget of data.layout)
      expect(parseWidget(widget)).not.toBeNull();
    // cold-room-2 (also in the group) has no readings: said, not invented.
    expect(data.skipped).toHaveLength(1);
  });

  it("names a dashboard for devices after them when no title is given", async () => {
    const world = createWorld({ role: "admin" });
    const data = ok(
      await runTool(
        "propose_dashboard",
        { devices: ["cold-room-1"] },
        world.ctx,
        world.deps,
      ),
    );
    expect(data.title).toBe("cold-room-1");
  });

  it("reports an unknown group instead of guessing", async () => {
    const world = createWorld({ role: "admin" });
    const result = await runTool(
      "propose_dashboard",
      { title: "X", groups: ["Garage"] },
      world.ctx,
      world.deps,
    );
    expect(code(result)).toBe("NO_VALID_WIDGETS");
  });
});

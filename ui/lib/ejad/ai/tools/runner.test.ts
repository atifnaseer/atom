import { describe, expect, it } from "vitest";
import { CONFIRMATION_TTL_MS } from "@/lib/ejad/ai/tools/confirmations";
import {
  CH1,
  CH2,
  CHILD_GROUP,
  createWorld,
  DEV1,
  DEV2,
  DEV3,
  DEVICE_KEY,
  GROUP,
  leakedSecrets,
  NOW,
  OTHER_WS,
  type Role,
  USER,
  USER_TOKEN,
  WS,
} from "@/lib/ejad/ai/tools/fake-world.test-helper";
import { AI_TOOLS, runTool, toolSpecs } from "@/lib/ejad/ai/tools/runner";
import type { ToolResult } from "@/lib/ejad/ai/tools/types";

type Data = Record<string, unknown> & {
  [key: string]: never;
};

function data(result: ToolResult) {
  if (!result.ok) throw new Error(`tool failed: ${JSON.stringify(result)}`);
  return result.data as Record<string, unknown> as Data &
    Record<string, unknown>;
}

function errorCode(result: ToolResult) {
  return result.ok ? null : result.error.code;
}

/** The user's side: the first call asks, the user approves in the app. */
async function approveFirst(
  world: ReturnType<typeof createWorld>,
  input: Record<string, unknown> = SEND,
) {
  const asked = await runTool("send_command", input, world.ctx, world.deps);
  expect(errorCode(asked)).toBe("CONFIRMATION_REQUIRED");
  if (asked.ok || !asked.confirmation) throw new Error("no confirmation");
  const approved = world.deps.confirmations.approve(
    asked.confirmation.id,
    USER,
    WS,
    NOW,
  );
  expect(approved?.approved).toBe(true);
  return asked.confirmation;
}

const SEND = {
  channel: CH2,
  device: DEV1,
  payload: [{ n: "valve", vb: true }],
  confirm: true,
};

/** A valid input for every tool. */
const INPUTS: Record<string, unknown> = {
  list_workspaces: {},
  list_devices: {},
  get_device: { device: DEV1 },
  list_channels: {},
  list_groups: {},
  get_latest_values: { channel: CH1 },
  list_measurements: {},
  list_connections: {},
  query_messages: { channel: CH1 },
  list_silent_devices: { minutes: 30 },
  get_dashboard_list: {},
  propose_dashboard: {
    title: "Cold rooms",
    widgets: [
      { type: "line", channel: CH1, measurements: ["temperature"] },
      { type: "gauge", channel: "Cold room", measurements: ["humidity"] },
    ],
  },
  diagnose_device: { device: DEV1 },
  send_command: SEND,
  connect_device: { device: DEV2, channel: CH1, type: "publish" },
  set_channel_storage: { channel: CH2, enabled: true },
};

/** Write tools that only ask (diagnose fixes): the app applies them. */
const FIX_TOOLS = ["connect_device", "set_channel_storage"];

const READ_TOOLS = AI_TOOLS.filter((t) => !t.write).map((t) => t.name);
const WORKSPACE_READ_TOOLS = AI_TOOLS.filter((t) => t.ability === "view").map(
  (t) => t.name,
);

describe("tool specs", () => {
  it("lists every tool with a description and a strict JSON schema", () => {
    const specs = toolSpecs();
    expect(specs.map((s) => s.name).sort()).toEqual(
      [
        "get_dashboard_list",
        "get_device",
        "get_latest_values",
        "list_measurements",
        "list_connections",
        "list_channels",
        "list_devices",
        "list_groups",
        "list_silent_devices",
        "list_workspaces",
        "query_messages",
        "send_command",
        "diagnose_device",
        "propose_dashboard",
      ].sort(),
    );
    for (const spec of specs) {
      expect(spec.description.length).toBeGreaterThan(20);
      expect(spec.inputSchema.type).toBe("object");
      expect(spec.inputSchema.additionalProperties).toBe(false);
      expect(spec.inputSchema).not.toHaveProperty("$schema");
    }
    const send = specs.find((s) => s.name === "send_command");
    // confirm is optional: leaving it out asks the user, it is not an error.
    // device is optional: the tool then uses the channel's only publisher.
    expect(send?.inputSchema.required).toEqual(["channel", "payload"]);
    expect(send?.inputSchema.properties).toHaveProperty("confirm");
  });

  it("has an input for every tool in these tests", () => {
    expect(Object.keys(INPUTS).sort()).toEqual(
      AI_TOOLS.map((t) => t.name).sort(),
    );
  });
});

describe("permissions per role", () => {
  const cases: [Role, string, string | null][] = [];
  for (const role of ["admin", "operator", "viewer", "none"] as Role[]) {
    for (const tool of WORKSPACE_READ_TOOLS)
      cases.push([role, tool, role === "none" ? "FORBIDDEN" : null]);
    for (const tool of ["send_command", ...FIX_TOOLS])
      cases.push([
        role,
        tool,
        role === "admin" || role === "operator"
          ? "CONFIRMATION_REQUIRED"
          : "FORBIDDEN",
      ]);
  }

  it.each(cases)("%s → %s → %s", async (role, tool, expected) => {
    const world = createWorld({ role, tokenScope: "write" });
    const result = await runTool(tool, INPUTS[tool], world.ctx, world.deps);
    expect(errorCode(result)).toBe(expected);
    if (
      expected === "FORBIDDEN" &&
      tool !== "send_command" &&
      !FIX_TOOLS.includes(tool)
    ) {
      // Refused before the tool touched anything.
      expect(world.queries.filter((q) => q !== "EjadRecordAiToolCall")).toEqual(
        ["EjadAccess"],
      );
    }
    if (expected !== null) {
      // send_command resolves its targets (for the audit row) but never
      // reveals a key or sends before it is allowed and confirmed.
      expect(world.queries).not.toContain("EjadRevealSharedKey");
      expect(world.readMessages).not.toHaveBeenCalled();
      expect(world.fetch).not.toHaveBeenCalled();
    }
  });

  it("list_workspaces needs no workspace role and reports the user's role", async () => {
    const world = createWorld({ role: "operator" });
    const result = data(
      await runTool("list_workspaces", {}, world.ctx, world.deps),
    );
    expect(result.workspaces).toEqual([
      {
        id: WS,
        name: "Demo",
        route: "ejad-demo",
        status: "active",
        role: "operator",
        selected: true,
      },
    ]);
  });

  it("refuses a workspace the user is not in, even when named explicitly", async () => {
    const world = createWorld({ role: "admin" });
    const result = await runTool(
      "list_devices",
      { workspace_id: OTHER_WS },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("FORBIDDEN");
  });

  it("needs a workspace for workspace tools", async () => {
    const world = createWorld();
    world.ctx.workspaceId = null;
    const result = await runTool("list_devices", {}, world.ctx, world.deps);
    expect(errorCode(result)).toBe("NO_WORKSPACE");
  });

  it("rejects unknown tools and unknown or bad fields", async () => {
    const world = createWorld();
    expect(
      errorCode(await runTool("delete_device", {}, world.ctx, world.deps)),
    ).toBe("UNKNOWN_TOOL");
    expect(
      errorCode(
        await runTool(
          "list_devices",
          { status: "deleted" },
          world.ctx,
          world.deps,
        ),
      ),
    ).toBe("BAD_REQUEST");
    expect(
      errorCode(
        await runTool(
          "list_devices",
          { include_keys: true },
          world.ctx,
          world.deps,
        ),
      ),
    ).toBe("BAD_REQUEST");
  });
});

describe("list_devices", () => {
  it("caps rows at AI_MAX_TOOL_ROWS and adds status counts", async () => {
    const world = createWorld({ devices: 30, maxRows: 10 });
    const result = data(
      await runTool("list_devices", { limit: 500 }, world.ctx, world.deps),
    );
    expect(result.devices).toHaveLength(10);
    expect(result.total).toBe(30);
    expect(result.truncated).toBe(true);
    expect(result.statusCounts).toEqual({
      active: 29,
      inactive: 1,
      suspended: 0,
    });
  });

  it("filters by group name, status and external ID", async () => {
    const world = createWorld();
    const byGroup = data(
      await runTool(
        "list_devices",
        { group: "cold rooms" },
        world.ctx,
        world.deps,
      ),
    );
    // Includes the child group "Freezer", and DEV1 (in both) only once.
    expect((byGroup.devices as { id: string }[]).map((d) => d.id)).toEqual([
      DEV1,
      DEV2,
    ]);
    expect(byGroup.total).toBe(2);
    expect(byGroup.groupsSearched).toBe(2);
    const child = data(
      await runTool(
        "list_devices",
        { group: "Freezer" },
        world.ctx,
        world.deps,
      ),
    );
    expect((child.devices as { id: string }[]).map((d) => d.id)).toEqual([
      DEV1,
      DEV2,
    ]);
    // include_child_groups: false → only devices directly in the group.
    const direct = data(
      await runTool(
        "list_devices",
        { group: "Cold rooms", include_child_groups: false },
        world.ctx,
        world.deps,
      ),
    );
    expect((direct.devices as { id: string }[]).map((d) => d.id)).toEqual([
      DEV1,
    ]);
    expect(direct.groupsSearched).toBe(1);
    const inactive = data(
      await runTool(
        "list_devices",
        { status: "inactive" },
        world.ctx,
        world.deps,
      ),
    );
    expect((inactive.devices as { id: string }[]).map((d) => d.id)).toEqual([
      DEV3,
    ]);
    const bySerial = data(
      await runTool(
        "list_devices",
        { search: "SN-cold-room-2" },
        world.ctx,
        world.deps,
      ),
    );
    expect((bySerial.devices as { id: string }[]).map((d) => d.id)).toEqual([
      DEV2,
    ]);
    expect(
      errorCode(
        await runTool("list_devices", { group: "nope" }, world.ctx, world.deps),
      ),
    ).toBe("NOT_FOUND");
  });
});

describe("get_device", () => {
  it("returns details without keys or secret metadata", async () => {
    const world = createWorld({ role: "operator" });
    const result = data(
      await runTool(
        "get_device",
        { device: "cold-room-1" },
        world.ctx,
        world.deps,
      ),
    );
    expect(result.id).toBe(DEV1);
    expect(result.metadata).toEqual({
      location: "Room 101",
      notes: "provisioned with token [redacted]",
    });
    expect(result.connections).toEqual([
      {
        channelId: CH2,
        channelName: "Commands",
        publish: true,
        subscribe: false,
      },
    ]);
    expect(world.queries).not.toContain("EjadDeviceCredentials");
    expect(world.queries).not.toContain("EjadRevealSharedKey");
    expect(leakedSecrets(result)).toEqual([]);
  });

  it("still answers for viewers, without connections", async () => {
    const world = createWorld({ role: "viewer" });
    const result = data(
      await runTool("get_device", { device: DEV1 }, world.ctx, world.deps),
    );
    expect(result.connections).toBeNull();
  });

  it("does not find devices outside the workspace", async () => {
    const world = createWorld();
    const result = await runTool(
      "get_device",
      { device: "99999999-9999-4999-8999-999999999999" },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("NOT_FOUND");
  });
});

describe("list_channels, list_groups, get_dashboard_list", () => {
  it("lists channels with storage state", async () => {
    const world = createWorld();
    const result = data(
      await runTool("list_channels", {}, world.ctx, world.deps),
    );
    expect(result.channels).toEqual([
      expect.objectContaining({
        id: CH1,
        route: "cold-room",
        storesMessages: true,
      }),
      expect.objectContaining({
        id: CH2,
        route: "commands",
        storesMessages: false,
      }),
    ]);
  });

  it("lists groups with paths and dashboards with widget counts", async () => {
    const world = createWorld();
    const groups = data(
      await runTool("list_groups", {}, world.ctx, world.deps),
    );
    expect(groups.groups).toEqual([
      expect.objectContaining({ id: GROUP, path: "Cold rooms" }),
      expect.objectContaining({
        id: CHILD_GROUP,
        path: "Cold rooms / Freezer",
      }),
    ]);
    const dashboards = data(
      await runTool("get_dashboard_list", {}, world.ctx, world.deps),
    );
    expect(dashboards.dashboards).toEqual([
      {
        id: "d1",
        name: "Cold chain",
        widgets: 0,
        updatedAt: "2026-12-01T00:00:00Z",
      },
    ]);
  });
});

describe("get_latest_values", () => {
  it("returns the latest of each measurement, with secrets in values redacted", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "get_latest_values",
        { channel: "cold-room" },
        world.ctx,
        world.deps,
      ),
    );
    const values = result.values as { name: string; value: unknown }[];
    expect(Object.fromEntries(values.map((v) => [v.name, v.value]))).toEqual({
      temperature: 4.2,
      humidity: 61,
      status: "ok [redacted]",
    });
    expect(leakedSecrets(result)).toEqual([]);
  });

  it("reads only the named measurements", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "get_latest_values",
        { channel: CH1, names: ["humidity"] },
        world.ctx,
        world.deps,
      ),
    );
    expect(result.values).toEqual([
      expect.objectContaining({ name: "humidity", value: 61 }),
    ]);
  });
});

describe("query_messages", () => {
  it("defaults to the last 24 hours and returns rows when few", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "query_messages",
        { channel: CH1, name: "temperature" },
        world.ctx,
        world.deps,
      ),
    );
    expect(result.from).toBe(new Date(NOW - 86_400_000).toISOString());
    expect(result.to).toBe(new Date(NOW).toISOString());
    expect(result.messages).toHaveLength(2);
    const params = world.readMessages.mock.calls[0][0]
      .params as URLSearchParams;
    expect(params.get("name")).toBe("temperature");
    expect(params.get("from")).toBe(
      String(BigInt(NOW - 86_400_000) * BigInt(1_000_000)),
    );
  });

  it("refuses ranges over 31 days and bad times", async () => {
    const world = createWorld();
    const tooLong = await runTool(
      "query_messages",
      {
        channel: CH1,
        from: "2026-10-01T00:00:00Z",
        to: "2026-12-01T00:00:00Z",
      },
      world.ctx,
      world.deps,
    );
    expect(errorCode(tooLong)).toBe("RANGE_TOO_LONG");
    const bad = await runTool(
      "query_messages",
      { channel: CH1, from: "yesterday" },
      world.ctx,
      world.deps,
    );
    expect(errorCode(bad)).toBe("BAD_REQUEST");
    expect(world.readMessages).not.toHaveBeenCalled();
    const ok = await runTool(
      "query_messages",
      {
        channel: CH1,
        from: "2026-11-11T12:00:00Z",
        to: "2026-12-12T12:00:00Z",
      },
      world.ctx,
      world.deps,
    );
    expect(ok.ok).toBe(true);
  });

  it("summarises large results with count, min, max, avg and latest", async () => {
    const messages = Array.from({ length: 120 }, (_, i) => ({
      name: "temperature",
      unit: "Cel",
      value: i % 10,
      publisher: DEV1,
      time: (NOW - (i + 1) * 60_000) * 1e6,
    }));
    const world = createWorld({ messages, maxRows: 100 });
    const result = data(
      await runTool(
        "query_messages",
        { channel: CH1, limit: 1000 },
        world.ctx,
        world.deps,
      ),
    );
    const params = world.readMessages.mock.calls[0][0]
      .params as URLSearchParams;
    expect(params.get("limit")).toBe("100");
    expect(result).not.toHaveProperty("messages");
    expect(result.total).toBe(120);
    expect(result.complete).toBe(false);
    expect(result.summary).toEqual([
      expect.objectContaining({
        name: "temperature",
        count: 100,
        min: 0,
        max: 9,
        avg: 4.5,
        latest: expect.objectContaining({ value: 0 }),
      }),
    ]);
  });

  it("passes aggregation to the reader", async () => {
    const world = createWorld();
    await runTool(
      "query_messages",
      { channel: CH1, aggregation: "avg", interval: "15m" },
      world.ctx,
      world.deps,
    );
    const params = world.readMessages.mock.calls[0][0]
      .params as URLSearchParams;
    expect(params.get("aggregation")).toBe("avg");
    expect(params.get("interval")).toBe("15m");
  });
});

describe("list_silent_devices", () => {
  it("lists enabled devices without recent messages", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "list_silent_devices",
        { minutes: 30 },
        world.ctx,
        world.deps,
      ),
    );
    expect((result.silent as { id: string }[]).map((d) => d.id)).toEqual([
      DEV2,
    ]);
    expect(result.checkedDevices).toBe(2);
    expect(result.complete).toBe(true);
  });

  it("can leave child groups out", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "list_silent_devices",
        { minutes: 30, group: "Cold rooms", include_child_groups: false },
        world.ctx,
        world.deps,
      ),
    );
    expect(result.checkedDevices).toBe(1);
    expect(result.silent).toEqual([]);
  });

  it("includes devices in child groups when filtering by group", async () => {
    const world = createWorld();
    const result = data(
      await runTool(
        "list_silent_devices",
        { minutes: 30, group: "Cold rooms" },
        world.ctx,
        world.deps,
      ),
    );
    expect(result.checkedDevices).toBe(2);
    expect((result.silent as { id: string }[]).map((d) => d.id)).toEqual([
      DEV2,
    ]);
    expect(result.complete).toBe(true);
  });

  it("caps the window at 31 days", async () => {
    const world = createWorld();
    const result = await runTool(
      "list_silent_devices",
      { minutes: 31 * 24 * 60 + 1 },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("BAD_REQUEST");
  });
});

describe("send_command", () => {
  it("sends as an operator after the user approves", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
    const confirmation = await approveFirst(world);
    expect(confirmation.summary).toEqual({
      device: { id: DEV1, name: "cold-room-1" },
      channel: { id: CH2, name: "Commands" },
      payload: [{ n: "valve", vb: true }],
    });
    expect(world.fetch).not.toHaveBeenCalled();

    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(data(result)).toEqual({
      sent: true,
      topic: "m/ejad-demo/c/commands",
      channel: { id: CH2, name: "Commands" },
      device: { id: DEV1, name: "cold-room-1" },
      records: 1,
    });
    expect(world.posts).toHaveLength(1);
    expect(JSON.parse(String(world.posts[0].init.body))).toEqual([
      { n: "valve", vb: true, t: NOW / 1000 },
    ]);
    // The key is used to publish, but never returned or audited.
    expect(leakedSecrets(result)).toEqual([]);
    expect(leakedSecrets(world.audits)).toEqual([]);
    expect(world.audits.map((a) => [a.tool, a.ok, a.errorCode])).toEqual([
      ["send_command", false, "CONFIRMATION_REQUIRED"],
      ["send_command_request", true, null],
      ["send_command", true, null],
    ]);
  });

  it.each([
    ["missing", { ...SEND, confirm: undefined }],
    ["false", { ...SEND, confirm: false }],
  ])("asks the user when confirm is %s", async (_label, input) => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    const result = await runTool("send_command", input, world.ctx, world.deps);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.code).toBe("CONFIRMATION_REQUIRED");
    expect(result.error.message).toMatch(
      /Nothing was sent\. Ask the user to confirm: device, channel, payload/,
    );
    expect(result.confirmation).toMatchObject({
      tool: "send_command",
      approved: false,
      summary: {
        device: { id: DEV1 },
        channel: { id: CH2 },
        payload: [{ n: "valve", vb: true }],
      },
    });
    expect(world.fetch).not.toHaveBeenCalled();
    expect(world.queries).not.toContain("EjadRevealSharedKey");
  });

  it("never treats the model's confirm: true as approval", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    for (let i = 0; i < 3; i++) {
      const result = await runTool("send_command", SEND, world.ctx, world.deps);
      expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    }
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("asks again when an approved command is called without confirm", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    await approveFirst(world);
    const result = await runTool(
      "send_command",
      { ...SEND, confirm: false },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("only the user, in the same workspace, can approve", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    const asked = await runTool("send_command", SEND, world.ctx, world.deps);
    if (asked.ok || !asked.confirmation) throw new Error("no confirmation");
    const { id } = asked.confirmation;
    const store = world.deps.confirmations;
    expect(
      store.approve(id, "00000000-0000-0000-0000-00000000beef", WS, NOW),
    ).toBeNull();
    expect(store.approve(id, USER, OTHER_WS, NOW)).toBeNull();
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("needs a new confirmation when the payload changes", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    await approveFirst(world);
    const result = await runTool(
      "send_command",
      { ...SEND, payload: [{ n: "valve", vb: false }] },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    if (!result.ok)
      expect(result.confirmation?.summary.payload).toEqual([
        { n: "valve", vb: false },
      ]);
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("uses an approval once", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    await approveFirst(world);
    expect(
      (await runTool("send_command", SEND, world.ctx, world.deps)).ok,
    ).toBe(true);
    const again = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(again)).toBe("CONFIRMATION_REQUIRED");
    expect(world.fetch).toHaveBeenCalledTimes(1);
  });

  it("refuses an expired approval", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    await approveFirst(world);
    world.deps.now = () => NOW + CONFIRMATION_TTL_MS + 1;
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    if (!result.ok) expect(result.confirmation?.approved).toBe(false);
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("refuses with a read-only token, even for admins", async () => {
    const world = createWorld({ role: "admin", tokenScope: "read" });
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(result)).toBe("READ_ONLY_TOKEN");
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("refuses when neither Atom nor the log can audit it", async () => {
    const world = createWorld({
      role: "admin",
      tokenScope: "write",
      atomAuditFails: true,
      logFails: true,
    });
    await approveFirst(world);
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(result)).toBe("AUDIT_UNAVAILABLE");
    expect(world.fetch).not.toHaveBeenCalled();
    expect(world.queries).not.toContain("EjadRevealSharedKey");
  });

  it("sends when Atom audit fails but the log works", async () => {
    const world = createWorld({
      role: "admin",
      tokenScope: "write",
      atomAuditFails: true,
    });
    await approveFirst(world);
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(result.ok).toBe(true);
    expect(world.logLines.map((l) => JSON.parse(l).tool)).toEqual([
      "send_command",
      "send_command_request",
      "send_command",
    ]);
  });

  it("refuses a device that is not connected for publishing, before any card", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
    const result = await runTool(
      "send_command",
      { ...SEND, channel: CH1 },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("NOT_A_PUBLISHER");
    expect(result.ok || result.confirmation).toBeFalsy();
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("checks the SenML payload", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
    for (const payload of [
      [],
      [{ n: "valve", vb: true, v: 1 }],
      [{ n: "valve" }],
      [{ n: "bad name!", v: 1 }],
      [{ n: "valve", v: 1, extra: "x" }],
      Array.from({ length: 21 }, () => ({ n: "valve", v: 1 })),
    ]) {
      const result = await runTool(
        "send_command",
        { ...SEND, payload },
        world.ctx,
        world.deps,
      );
      expect(errorCode(result), JSON.stringify(payload)).toBe("BAD_REQUEST");
    }
    expect(world.fetch).not.toHaveBeenCalled();
  });

  it("puts the channel and device ids on every audit row, even by name", async () => {
    const byName = {
      ...SEND,
      channel: "Commands",
      device: "cold-room-1",
    };
    const viewer = createWorld({ role: "viewer", tokenScope: "write" });
    await runTool("send_command", byName, viewer.ctx, viewer.deps);
    const reader = createWorld({ role: "admin", tokenScope: "read" });
    await runTool("send_command", byName, reader.ctx, reader.deps);
    const operator = createWorld({ role: "operator", tokenScope: "write" });
    await approveFirst(operator, byName);
    await runTool("send_command", byName, operator.ctx, operator.deps);

    const rows = [...viewer.audits, ...reader.audits, ...operator.audits];
    expect(rows.map((a) => [a.tool, a.errorCode])).toEqual([
      ["send_command", "FORBIDDEN"],
      ["send_command", "READ_ONLY_TOKEN"],
      ["send_command", "CONFIRMATION_REQUIRED"],
      ["send_command_request", null],
      ["send_command", null],
    ]);
    for (const row of rows) expect(row.targetIds).toEqual([CH2, DEV1]);
  });
});

describe("audit", () => {
  it("audits every call in Atom as the user with only ids and codes", async () => {
    const world = createWorld({ role: "viewer" });
    await runTool("get_device", { device: DEV1 }, world.ctx, world.deps);
    await runTool("send_command", SEND, world.ctx, world.deps);
    expect(world.atomAudits).toEqual([
      { tenantId: WS, tool: "get_device", targetIds: [DEV1], ok: true },
      {
        tenantId: WS,
        tool: "send_command",
        targetIds: [CH2, DEV1],
        ok: false,
        errorCode: "FORBIDDEN",
      },
    ]);
    expect(world.audits.every((a) => a.userId === USER)).toBe(true);
  });

  it("never fails a read tool when auditing fails", async () => {
    const world = createWorld({ atomAuditFails: true, logFails: true });
    for (const tool of READ_TOOLS) {
      const result = await runTool(tool, INPUTS[tool], world.ctx, world.deps);
      expect(result.ok, tool).toBe(true);
    }
  });

  it("logs to the server when Atom refuses the audit row", async () => {
    const world = createWorld({ atomAuditFails: true });
    await runTool("list_channels", {}, world.ctx, world.deps);
    expect(world.logLines).toHaveLength(1);
    expect(JSON.parse(world.logLines[0])).toMatchObject({
      event: "ai.tool_call",
      user: USER,
      tool: "list_channels",
      workspace: WS,
      ok: true,
      atom_audit: "ATOM_UNREACHABLE",
    });
  });
});

describe("no secrets in any output", () => {
  it.each(AI_TOOLS.map((t) => t.name))("%s", async (tool) => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    if (tool === "send_command") await approveFirst(world);
    const result = await runTool(tool, INPUTS[tool], world.ctx, world.deps);
    if (FIX_TOOLS.includes(tool))
      expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
    else expect(result.ok).toBe(true);
    expect(leakedSecrets(result)).toEqual([]);
    expect(leakedSecrets(world.audits)).toEqual([]);
    expect(leakedSecrets(world.atomAudits)).toEqual([]);
    expect(leakedSecrets(world.logLines)).toEqual([]);
    const text = JSON.stringify(result);
    expect(text).not.toMatch(/"(key|secret|password|token|credentials?)"/i);
  });

  it("redacts secrets from error messages", async () => {
    const world = createWorld({ role: "admin" });
    world.gql.mockImplementationOnce(async () => {
      const { AtomGraphqlError } = await import("@/lib/graphql/client");
      throw new AtomGraphqlError([
        {
          message: `bad token ${USER_TOKEN} and key=${DEVICE_KEY}`,
          extensions: { code: "BAD_REQUEST" },
        } as never,
      ]);
    });
    const result = await runTool("list_devices", {}, world.ctx, world.deps);
    expect(errorCode(result)).toBe("BAD_REQUEST");
    expect(leakedSecrets(result)).toEqual([]);
  });

  it("hides unexpected error text", async () => {
    const world = createWorld({ role: "admin" });
    world.readMessages.mockRejectedValueOnce(
      new Error(`connect to reader with ${DEVICE_KEY} failed`),
    );
    const result = await runTool(
      "get_latest_values",
      { channel: CH1 },
      world.ctx,
      world.deps,
    );
    expect(result).toEqual({
      ok: false,
      error: { code: "INTERNAL", message: "The tool failed unexpectedly." },
    });
  });
});

describe("MCP agent calls (ctx.agent)", () => {
  function agentWorld(scope: "read" | "commands", role: Role = "operator") {
    const world = createWorld({
      role,
      tokenScope: scope === "commands" ? "write" : "read",
    });
    world.ctx.agent = {
      credentialId: "0f1e2d3c-4b5a-4968-8776-655443322110",
      name: "Claude laptop",
      scope,
      approvalUrl: (id) => `http://app.test/ai/requests/${id}`,
    };
    return world;
  }

  it("cannot name another workspace", async () => {
    const world = agentWorld("read");
    const result = await runTool(
      "list_devices",
      { workspace_id: OTHER_WS },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("WORKSPACE_NOT_ALLOWED");
    expect(world.queries).not.toContain("EjadDevices");
    // Audited against the token's own workspace, not the named one.
    expect(world.audits.at(-1)).toMatchObject({
      workspaceId: WS,
      errorCode: "WORKSPACE_NOT_ALLOWED",
    });
  });

  it("lists only the token's workspace", async () => {
    const world = agentWorld("read");
    world.ctx.workspaceId = OTHER_WS;
    const result = await runTool("list_workspaces", {}, world.ctx, world.deps);
    expect(data(result)).toEqual({
      total: 0,
      truncated: false,
      workspaces: [],
    });
  });

  it("audits with the token's name and scope, never the token", async () => {
    const world = agentWorld("read");
    await runTool("list_channels", {}, world.ctx, world.deps);
    expect(world.audits.at(-1)).toMatchObject({
      tool: "list_channels",
      ok: true,
      agent: { name: "Claude laptop", scope: "read" },
    });
    expect(world.atomAudits.at(-1)).toMatchObject({
      tool: "list_channels",
      source: "mcp",
      tokenName: "Claude laptop",
      tokenScope: "read",
    });
    expect(JSON.stringify(world.atomAudits)).not.toContain(USER_TOKEN);
  });

  it("a read-only token can never ask for a command", async () => {
    const world = agentWorld("read", "admin");
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(result)).toBe("READ_ONLY_TOKEN");
    expect(world.fetch).not.toHaveBeenCalled();
    expect(world.queries).not.toContain("EjadRevealSharedKey");
  });

  it("a commands token only asks: confirm: true never sends", async () => {
    const world = agentWorld("commands");
    for (let i = 0; i < 2; i++) {
      const result = await runTool("send_command", SEND, world.ctx, world.deps);
      expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
      if (result.ok) return;
      expect(result.confirmation).toMatchObject({
        origin: "mcp",
        summary: {
          device: { id: DEV1 },
          channel: { id: CH2 },
          payload: [{ n: "valve", vb: true }],
        },
      });
      expect(result.confirmation?.approvalUrl).toBe(
        `http://app.test/ai/requests/${result.confirmation?.id}`,
      );
    }
    expect(world.fetch).not.toHaveBeenCalled();
    expect(world.queries).not.toContain("EjadRevealSharedKey");
  });

  it("an approved MCP request sends once in the user's session, never from the agent", async () => {
    const world = agentWorld("commands");
    const asked = await runTool("send_command", SEND, world.ctx, world.deps);
    if (asked.ok || !asked.confirmation) throw new Error("no confirmation");
    const entry = world.deps.confirmations.approve(
      asked.confirmation.id,
      USER,
      WS,
      NOW,
    );
    if (!entry?.request) throw new Error("no stored request");

    // Even approved, the agent's own call still does not send.
    const again = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(errorCode(again)).toBe("CONFIRMATION_REQUIRED");
    expect(world.fetch).not.toHaveBeenCalled();

    // The app sends with the user's session (no agent, origin mcp).
    const session = {
      token: "session-jwt",
      entityId: USER,
      workspaceId: WS,
      tokenScope: "write" as const,
      confirmationOrigin: "mcp" as const,
    };
    const sent = await runTool(
      "send_command",
      { ...entry.request, confirm: true },
      session,
      world.deps,
    );
    expect(data(sent)).toMatchObject({ sent: true, records: 1 });
    expect(world.posts).toHaveLength(1);
    const twice = await runTool(
      "send_command",
      { ...entry.request, confirm: true },
      session,
      world.deps,
    );
    expect(errorCode(twice)).toBe("CONFIRMATION_REQUIRED");
    expect(world.posts).toHaveLength(1);
  });

  it("a chat approval cannot send an MCP request, nor the other way round", async () => {
    const world = agentWorld("commands");
    const asked = await runTool("send_command", SEND, world.ctx, world.deps);
    if (asked.ok || !asked.confirmation) throw new Error("no confirmation");
    world.deps.confirmations.approve(asked.confirmation.id, USER, WS, NOW);
    const chat = await runTool(
      "send_command",
      SEND,
      { ...world.ctx, agent: undefined },
      world.deps,
    );
    expect(errorCode(chat)).toBe("CONFIRMATION_REQUIRED");
    expect(world.fetch).not.toHaveBeenCalled();
  });
});

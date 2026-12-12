import { describe, expect, it } from "vitest";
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
  query_messages: { channel: CH1 },
  list_silent_devices: { minutes: 30 },
  get_dashboard_list: {},
  send_command: SEND,
};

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
        "list_channels",
        "list_devices",
        "list_groups",
        "list_silent_devices",
        "list_workspaces",
        "query_messages",
        "send_command",
      ].sort(),
    );
    for (const spec of specs) {
      expect(spec.description.length).toBeGreaterThan(20);
      expect(spec.inputSchema.type).toBe("object");
      expect(spec.inputSchema.additionalProperties).toBe(false);
      expect(spec.inputSchema).not.toHaveProperty("$schema");
    }
    const send = specs.find((s) => s.name === "send_command");
    expect(send?.inputSchema.required).toEqual(
      expect.arrayContaining(["channel", "device", "payload", "confirm"]),
    );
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
    cases.push([
      role,
      "send_command",
      role === "admin" || role === "operator" ? null : "FORBIDDEN",
    ]);
  }

  it.each(cases)("%s → %s → %s", async (role, tool, expected) => {
    const world = createWorld({ role, tokenScope: "write" });
    const result = await runTool(tool, INPUTS[tool], world.ctx, world.deps);
    expect(errorCode(result)).toBe(expected);
    if (expected === "FORBIDDEN") {
      // Refused before the tool touched anything.
      expect(world.queries.filter((q) => q !== "EjadRecordAiToolCall")).toEqual(
        ["EjadAccess"],
      );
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
  it("sends as an operator with a write token and confirm: true", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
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
    expect(world.audits.map((a) => [a.tool, a.ok])).toEqual([
      ["send_command_request", true],
      ["send_command", true],
    ]);
  });

  it("refuses without confirm: true", async () => {
    const world = createWorld({ role: "admin", tokenScope: "write" });
    const result = await runTool(
      "send_command",
      { ...SEND, confirm: false },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("CONFIRMATION_REQUIRED");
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
    const result = await runTool("send_command", SEND, world.ctx, world.deps);
    expect(result.ok).toBe(true);
    expect(world.logLines.map((l) => JSON.parse(l).tool)).toEqual([
      "send_command_request",
      "send_command",
    ]);
  });

  it("refuses a device that is not connected for publishing", async () => {
    const world = createWorld({ role: "operator", tokenScope: "write" });
    const result = await runTool(
      "send_command",
      { ...SEND, channel: CH1 },
      world.ctx,
      world.deps,
    );
    expect(errorCode(result)).toBe("SEND_REFUSED");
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
    const result = await runTool(tool, INPUTS[tool], world.ctx, world.deps);
    expect(result.ok).toBe(true);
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

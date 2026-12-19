// propose_dashboard (Phase AI-3, C4): turns the model's widget list into a
// dashboard draft in the Phase 7 format (lib/ejad/dashboards.ts), checked
// on the server: every channel must exist in the workspace and store
// messages, and every measurement must be one the channel really stores
// (read from the message reader as the user). Nothing is invented and
// nothing is saved: the draft waits in memory (drafts.ts) until the user
// clicks Create / Apply in the chat.

import { z } from "zod";
import type { DraftChange } from "@/lib/ejad/ai/tools/drafts";
import {
  devicesInGroups,
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  resolveGroupSubtree,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import {
  type ToolCall,
  type ToolDefinition,
  ToolError,
} from "@/lib/ejad/ai/tools/types";
import {
  CHANNELS_QUERY,
  type Channel,
  channelLabel,
} from "@/lib/ejad/channels";
import {
  DASHBOARDS_QUERY,
  type Dashboard,
  DEFAULT_WIDGET_SIZE,
  dashboardName,
  LINE_MAX_SERIES,
  newWidgetId,
  parseLayout,
  parseWidget,
  TABLE_ROW_OPTIONS,
  THRESHOLD_COLORS,
  TIME_RANGES,
  validateDashboardName,
  WIDGET_SIZES,
  WIDGET_TYPES,
  type Widget,
  widgetTitle,
} from "@/lib/ejad/dashboards";
import type { Device } from "@/lib/ejad/devices";
import { READER_MAX_LIMIT, type ReaderMessage } from "@/lib/ejad/messages";
import { storeState } from "@/lib/ejad/store-messages";

export const DASHBOARD_TOOL = "propose_dashboard";
export const MAX_DRAFT_WIDGETS = 12;
/** Most widgets a saved layout may hold after a change. */
export const MAX_LAYOUT_WIDGETS = 40;
const TITLE_MAX = 80;

const widgetInput = z
  .object({
    type: z
      .enum(WIDGET_TYPES)
      .describe(
        "line = chart over time, value = latest value with colour thresholds, gauge = dial between min and max, table = latest messages, device_status = device counts (no channel).",
      ),
    title: z.string().max(TITLE_MAX).optional(),
    size: z.enum(WIDGET_SIZES).optional(),
    channel: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Channel name or ID from list_measurements (not for device_status).",
      ),
    measurements: z
      .array(z.string().min(1).max(100))
      .max(LINE_MAX_SERIES)
      .optional()
      .describe(
        "Exact measurement names from list_measurements, e.g. 'kitchen-climate-01:temperature'. line: 1-8 names; value and gauge: exactly 1; table: 0-1 (none = all).",
      ),
    range: z.enum(TIME_RANGES).optional().describe("line only; default 6h."),
    unit: z.string().max(16).optional(),
    min: z.number().finite().optional().describe("gauge only."),
    max: z.number().finite().optional().describe("gauge only."),
    thresholds: z
      .array(
        z
          .object({
            value: z.number().finite(),
            color: z.enum(THRESHOLD_COLORS),
          })
          .strict(),
      )
      .max(4)
      .optional()
      .describe(
        "value only: from `value` upwards the reading shows in `color`.",
      ),
    rows: z
      .number()
      .int()
      .optional()
      .describe(`table only: one of ${TABLE_ROW_OPTIONS.join(", ")}.`),
  })
  .strict();

const proposeInput = z
  .object({
    workspace_id: workspaceField,
    title: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe(
        "Name of a new dashboard (required unless `dashboard` is given).",
      ),
    dashboard: z
      .string()
      .min(1)
      .optional()
      .describe(
        "To change an existing dashboard: its ID or exact name (see get_dashboard_list). Leave out to propose a new one.",
      ),
    widgets: z
      .array(widgetInput)
      .max(MAX_DRAFT_WIDGETS)
      .default([])
      .describe("Widgets to add."),
    groups: z
      .array(z.string().min(1).max(100))
      .max(10)
      .optional()
      .describe(
        "Device groups (rooms or areas, e.g. Kitchen, Utilities; exact names or IDs). The server adds widgets for what the devices in them (and in their child groups) really store. Use this for a dashboard about rooms or areas.",
      ),
    devices: z
      .array(z.string().min(1).max(100))
      .max(20)
      .optional()
      .describe(
        "Devices (exact names or IDs); the server adds widgets for what each really stores.",
      ),
    remove: z
      .array(z.string().min(1).max(TITLE_MAX))
      .max(MAX_DRAFT_WIDGETS)
      .optional()
      .describe(
        "Existing widgets to remove (their title or ID); changes only.",
      ),
  })
  .strict();

type WidgetRequest = z.infer<typeof widgetInput>;

type ChannelData = {
  channel: Channel;
  /**
   * Measurement name → unit, min and max of recent numeric values, and
   * whether it sent numbers and/or yes/no (bool) readings.
   */
  names: Map<
    string,
    {
      unit: string | null;
      min: number | null;
      max: number | null;
      numeric: boolean;
      bool: boolean;
    }
  >;
};

/** What the reader has for a channel (recent messages, as the user). */
async function channelData(
  call: ToolCall,
  ref: string,
  cache: Map<string, ChannelData>,
): Promise<ChannelData> {
  const channel = await resolveChannel(call, ref);
  const cached = cache.get(channel.id);
  if (cached) return cached;
  const names: ChannelData["names"] = new Map();
  if (storeState(channel).enabled) {
    const page = await call.deps.readMessages({
      workspaceId: requireWorkspace(call),
      channelId: channel.id,
      params: new URLSearchParams({ limit: String(READER_MAX_LIMIT) }),
      signal: call.ctx.signal,
    });
    for (const m of page.messages) {
      if (!m.name) continue;
      const entry = names.get(m.name) ?? {
        unit: m.unit ?? null,
        min: null,
        max: null,
        numeric: false,
        bool: false,
      };
      if (typeof m.value === "number" && Number.isFinite(m.value)) {
        entry.numeric = true;
        entry.min = entry.min === null ? m.value : Math.min(entry.min, m.value);
        entry.max = entry.max === null ? m.value : Math.max(entry.max, m.value);
      }
      if (typeof m.bool_value === "boolean") entry.bool = true;
      names.set(m.name, entry);
    }
  }
  const data = { channel, names };
  cache.set(channel.id, data);
  return data;
}

/**
 * The stored measurement `given` refers to: the exact name, the same name
 * in another case, or the only name ending in ":<given>". Never a new one.
 */
export function matchMeasurement(
  given: string,
  available: string[],
): string | null {
  if (available.includes(given)) return given;
  const lower = given.toLowerCase();
  const sameCase = available.filter((n) => n.toLowerCase() === lower);
  if (sameCase.length === 1) return sameCase[0];
  const suffix = available.filter((n) => n.toLowerCase().endsWith(`:${lower}`));
  return suffix.length === 1 ? suffix[0] : null;
}

/** A readable gauge range around the values seen (percentages 0–100). */
export function gaugeRange(
  unit: string | null,
  min: number | null,
  max: number | null,
): { min: number; max: number } {
  if (unit && /^%/.test(unit)) return { min: 0, max: 100 };
  if (min === null || max === null) return { min: 0, max: 100 };
  const span = Math.max(max - min, Math.abs(max) * 0.2, 1);
  let lo = Math.floor(min - span * 0.5);
  const hi = Math.ceil(max + span * 0.5);
  if (min >= 0) lo = Math.max(0, lo);
  return { min: lo, max: hi > lo ? hi : lo + 1 };
}

type Built = { widget: Widget; channelName: string | null };

/**
 * The widgets for one request: normally one. Yes/no readings (leak, door,
 * motion, smoke…) can't be charted or gauged, so a line chart or gauge
 * asked for them becomes one value widget per reading, with a note.
 */
async function buildWidget(
  call: ToolCall,
  request: WidgetRequest,
  cache: Map<string, ChannelData>,
  notes: string[],
): Promise<Built[]> {
  const base = {
    id: newWidgetId(),
    type: request.type,
    title: (request.title ?? "").trim(),
    size: request.size ?? DEFAULT_WIDGET_SIZE[request.type],
  };
  if (request.type === "device_status") {
    const widget = parseWidget(base);
    if (!widget) throw new ToolError("BAD_WIDGET", "Invalid widget.");
    return [{ widget, channelName: null }];
  }
  if (!request.channel)
    throw new ToolError(
      "BAD_WIDGET",
      `A ${request.type} widget needs a channel.`,
    );
  const data = await channelData(call, request.channel, cache);
  const label = channelLabel(data.channel);
  if (!storeState(data.channel).enabled)
    throw new ToolError(
      "CHANNEL_NOT_STORED",
      `${label} does not store messages, so a widget on it would stay empty.`,
    );
  const available = [...data.names.keys()].sort();
  const wanted = [...new Set(request.measurements ?? [])];
  const names: string[] = [];
  for (const given of wanted) {
    const match = matchMeasurement(given, available);
    if (!match)
      throw new ToolError(
        "UNKNOWN_MEASUREMENT",
        `${label} has no stored measurement ${JSON.stringify(given)}. It has: ${available.slice(0, 12).join(", ") || "no recent readings"}.`,
      );
    if (!names.includes(match)) names.push(match);
  }
  const yesNo = (name: string) => {
    const seen = data.names.get(name);
    return seen?.bool === true && !seen.numeric;
  };
  const extra: Built[] = [];
  if (request.type === "line" || request.type === "gauge") {
    const flags = names.filter(yesNo);
    for (const name of flags) {
      const widget = parseWidget({
        id: newWidgetId(),
        type: "value",
        title: names.length === 1 && base.title ? base.title : shortName(name),
        size: DEFAULT_WIDGET_SIZE.value,
        channelId: data.channel.id,
        name,
        unit: "",
        thresholds: [],
      });
      if (widget) extra.push({ widget, channelName: label });
    }
    if (flags.length > 0)
      notes.push(
        `${flags.join(", ")} ${flags.length === 1 ? "is a yes/no reading" : "are yes/no readings"}, so ${flags.length === 1 ? "it is" : "they are"} shown as a value widget instead of a ${request.type === "line" ? "line chart" : "gauge"}.`,
      );
    names.splice(0, names.length, ...names.filter((n) => !yesNo(n)));
    if (names.length === 0 && extra.length > 0) return extra;
  }
  let raw: Record<string, unknown>;
  switch (request.type) {
    case "line":
      if (names.length === 0)
        throw new ToolError(
          "BAD_WIDGET",
          "A line chart needs at least one measurement.",
        );
      raw = {
        ...base,
        channelId: data.channel.id,
        names,
        range: request.range ?? "6h",
      };
      break;
    case "value":
    case "gauge": {
      if (names.length !== 1)
        throw new ToolError(
          "BAD_WIDGET",
          `A ${request.type} widget shows exactly one measurement.`,
        );
      const seen = data.names.get(names[0]);
      raw = {
        ...base,
        channelId: data.channel.id,
        name: names[0],
        unit: request.unit ?? "",
      };
      if (request.type === "value") raw.thresholds = request.thresholds ?? [];
      else {
        const auto = gaugeRange(
          seen?.unit ?? null,
          seen?.min ?? null,
          seen?.max ?? null,
        );
        raw.min = request.min ?? auto.min;
        raw.max = request.max ?? auto.max;
        if ((raw.max as number) <= (raw.min as number))
          throw new ToolError(
            "BAD_WIDGET",
            "A gauge's max must be above its min.",
          );
      }
      break;
    }
    case "table":
      if (names.length > 1)
        throw new ToolError(
          "BAD_WIDGET",
          "A table shows one measurement or all of them.",
        );
      raw = {
        ...base,
        channelId: data.channel.id,
        name: names[0] ?? "",
        rows: TABLE_ROW_OPTIONS.includes(request.rows as never)
          ? request.rows
          : 10,
      };
      break;
  }
  const widget = parseWidget(raw);
  if (!widget) throw new ToolError("BAD_WIDGET", "Invalid widget.");
  return [{ widget, channelName: label }, ...extra];
}

function measurementsOf(widget: Widget): string[] {
  switch (widget.type) {
    case "line":
      // A copy: the result sanitizer drops an array it meets twice.
      return [...widget.names];
    case "value":
    case "gauge":
      return [widget.name];
    case "table":
      return widget.name ? [widget.name] : [];
    default:
      return [];
  }
}

/** Devices one group/device request covers, and stored channels read. */
const AUTO_MAX_DEVICES = 20;
const AUTO_MAX_CHANNELS = 10;
const AUTO_MAX_PROBES = 40;
const AUTO_MAX_WIDGETS = 24;

/** "kitchen-gas-01:gas" → "gas"; names without a device prefix stay. */
function shortName(name: string): string {
  const i = name.lastIndexOf(":");
  return i >= 0 ? name.slice(i + 1) : name;
}

type Seen = {
  numeric: boolean;
  bool: boolean;
  unit: string | null;
  min: number | null;
  max: number | null;
};

function noteMessage(map: Map<string, Seen>, m: ReaderMessage) {
  if (!m.name) return;
  const entry = map.get(m.name) ?? {
    numeric: false,
    bool: false,
    unit: m.unit ?? null,
    min: null,
    max: null,
  };
  if (typeof m.value === "number" && Number.isFinite(m.value)) {
    entry.numeric = true;
    entry.min = entry.min === null ? m.value : Math.min(entry.min, m.value);
    entry.max = entry.max === null ? m.value : Math.max(entry.max, m.value);
  }
  if (typeof m.bool_value === "boolean") entry.bool = true;
  map.set(m.name, entry);
}

/**
 * Widgets for what the devices in `groups` (with their child groups) and
 * `devices` really store: per device and channel, a line chart of its
 * numbers, a gauge for each percentage, a latest value for each other
 * number, and a latest value for each on/off reading (alarms, relays).
 */
async function autoWidgets(
  call: ToolCall,
  groups: string[],
  deviceRefs: string[],
): Promise<{ built: Built[]; skipped: string[]; channels: Channel[] }> {
  const workspaceId = requireWorkspace(call);
  const skipped: string[] = [];
  const byId = new Map<string, Device>();
  for (const ref of groups) {
    try {
      const subtree = await resolveGroupSubtree(call, ref, true);
      const { devices } = await devicesInGroups(call, subtree.groupIds, {
        status: "active",
      });
      for (const d of devices) byId.set(d.id, d);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      skipped.push(`No group named ${JSON.stringify(ref)}.`);
    }
  }
  for (const ref of deviceRefs) {
    try {
      const d = await resolveDevice(call, ref);
      byId.set(d.id, d);
    } catch (error) {
      if (!(error instanceof ToolError)) throw error;
      skipped.push(`No device named ${JSON.stringify(ref)}.`);
    }
  }
  const devices = [...byId.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, AUTO_MAX_DEVICES);
  if (devices.length === 0) return { built: [], skipped, channels: [] };

  const { resources } = await call.deps.gql<{
    resources: { items: Channel[] };
  }>({
    query: CHANNELS_QUERY,
    variables: { tenantId: workspaceId, limit: 200, offset: 0 },
  });
  const stored = resources.items
    .filter((c) => storeState(c).enabled)
    .slice(0, AUTO_MAX_CHANNELS);

  // seen[deviceId][channelId] = measurements
  const seen = new Map<string, Map<string, Map<string, Seen>>>();
  const note = (deviceId: string, channelId: string, m: ReaderMessage) => {
    const perDevice = seen.get(deviceId) ?? new Map();
    const perChannel = perDevice.get(channelId) ?? new Map();
    noteMessage(perChannel, m);
    perDevice.set(channelId, perChannel);
    seen.set(deviceId, perDevice);
  };
  const wanted = new Set(devices.map((d) => d.id));
  const partial: Channel[] = [];
  for (const channel of stored) {
    const page = await call.deps
      .readMessages({
        workspaceId,
        channelId: channel.id,
        params: new URLSearchParams({ limit: String(READER_MAX_LIMIT) }),
        signal: call.ctx.signal,
      })
      .catch(() => null);
    if (!page) continue;
    for (const m of page.messages)
      if (m.publisher && wanted.has(m.publisher))
        note(m.publisher, channel.id, m);
    if (page.total > page.messages.length) partial.push(channel);
  }
  // A busy channel may hide a slow device beyond the first page.
  let probes = 0;
  for (const device of devices) {
    if (seen.has(device.id)) continue;
    for (const channel of partial) {
      if (probes++ >= AUTO_MAX_PROBES) break;
      const page = await call.deps
        .readMessages({
          workspaceId,
          channelId: channel.id,
          params: new URLSearchParams({ publisher: device.id, limit: "100" }),
          signal: call.ctx.signal,
        })
        .catch(() => null);
      for (const m of page?.messages ?? []) note(device.id, channel.id, m);
    }
  }

  const built: Built[] = [];
  const used = new Set<string>();
  const push = (raw: Record<string, unknown>, channel: Channel) => {
    if (built.length >= AUTO_MAX_WIDGETS) return;
    const widget = parseWidget({ id: newWidgetId(), ...raw });
    if (!widget) return;
    built.push({ widget, channelName: channelLabel(channel) });
    used.add(channel.id);
  };
  for (const device of devices) {
    const perDevice = seen.get(device.id);
    if (!perDevice) {
      skipped.push(`${device.name} has no stored readings.`);
      continue;
    }
    for (const channel of stored) {
      const names = perDevice.get(channel.id);
      if (!names) continue;
      const entries = [...names.entries()].sort(([a], [b]) =>
        a.localeCompare(b),
      );
      const numeric = entries.filter(([, e]) => e.numeric);
      if (numeric.length > 0)
        push(
          {
            type: "line",
            title: `${device.name} · ${channelLabel(channel)}`,
            size: "large",
            channelId: channel.id,
            names: numeric.slice(0, LINE_MAX_SERIES).map(([n]) => n),
            range: "6h",
          },
          channel,
        );
      for (const [name, e] of entries) {
        const title = `${shortName(name)} · ${device.name}`;
        if (e.numeric && e.unit && /^%/.test(e.unit))
          push(
            {
              type: "gauge",
              title,
              size: "small",
              channelId: channel.id,
              name,
              unit: "",
              ...gaugeRange(e.unit, e.min, e.max),
            },
            channel,
          );
        else if (e.numeric || e.bool)
          push(
            {
              type: "value",
              title,
              size: "small",
              channelId: channel.id,
              name,
              unit: "",
              thresholds: [],
            },
            channel,
          );
      }
    }
  }
  if (devices.length < byId.size)
    skipped.push(`Only the first ${AUTO_MAX_DEVICES} devices were used.`);
  return {
    built,
    skipped,
    channels: stored.filter((c) => used.has(c.id)),
  };
}

async function findDashboard(call: ToolCall, ref: string): Promise<Dashboard> {
  const tenantId = requireWorkspace(call);
  const { resources } = await call.deps.gql<{
    resources: { items: Dashboard[] };
  }>({ query: DASHBOARDS_QUERY, variables: { tenantId } });
  const value = ref.trim();
  const lower = value.toLowerCase();
  const own = resources.items.filter(
    (d) => d.tenantId === tenantId && d.kind === "ejad_dashboard",
  );
  const found = own.filter((d) => d.id === value);
  const byName = found.length
    ? found
    : own.filter((d) => dashboardName(d).toLowerCase() === lower);
  if (byName.length === 0)
    throw new ToolError("NOT_FOUND", "No such dashboard in this workspace.");
  if (byName.length > 1)
    throw new ToolError(
      "AMBIGUOUS",
      "Several dashboards match; use the dashboard ID.",
    );
  call.targets.add(byName[0].id);
  return byName[0];
}

export const proposeDashboard: ToolDefinition<z.infer<typeof proposeInput>> = {
  name: DASHBOARD_TOOL,
  description:
    "Drafts a new dashboard, or a change to an existing one, from widgets on real channels and measurements (use the exact names from list_measurements). The server checks every channel and measurement and returns the draft; it saves nothing. The app shows the user a preview with Create / Apply and Discard.",
  input: proposeInput,
  ability: "view",
  chatOnly: true,
  async handler(input, call) {
    const workspaceId = requireWorkspace(call);
    const drafts = call.deps.drafts;
    if (!drafts) throw new ToolError("INTERNAL", "Drafts are not available.");
    // A "new" dashboard titled like an existing one is a change to that
    // one (models often pass the name as the title): never a duplicate.
    let existing = input.dashboard
      ? await findDashboard(call, input.dashboard)
      : null;
    if (!existing && input.title?.trim())
      existing = await findDashboard(call, input.title).catch((error) => {
        if (error instanceof ToolError && error.code === "NOT_FOUND")
          return null;
        throw error;
      });
    const title = existing
      ? dashboardName(existing)
      : (
          input.title ??
          (input.groups?.length ? input.groups.join(" & ") : undefined) ??
          (input.devices?.length ? input.devices.join(" & ") : undefined) ??
          ""
        ).trim();
    if (!existing) {
      const problem = validateDashboardName(title);
      if (problem)
        throw new ToolError(
          "BAD_REQUEST",
          `Give the new dashboard a title. ${problem}`,
        );
    }

    const cache = new Map<string, ChannelData>();
    const added: Built[] = [];
    const skipped: { index: number; code: string; reason: string }[] = [];
    const notes: string[] = [];
    for (const [index, request] of input.widgets.entries()) {
      try {
        added.push(...(await buildWidget(call, request, cache, notes)));
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        skipped.push({ index, code: error.code, reason: error.message });
      }
    }
    if (input.groups?.length || input.devices?.length) {
      const auto = await autoWidgets(
        call,
        input.groups ?? [],
        input.devices ?? [],
      );
      added.push(...auto.built);
      skipped.push(
        ...auto.skipped.map((reason, i) => ({
          index: input.widgets.length + i,
          code: "NOT_FOUND",
          reason,
        })),
      );
      for (const channel of auto.channels)
        if (!cache.has(channel.id))
          cache.set(channel.id, { channel, names: new Map() });
    }
    const channels: Record<string, string> = {};
    for (const { channel } of cache.values()) {
      channels[channel.id] = channelLabel(channel);
      call.targets.add(channel.id);
    }

    let layout: Widget[] = existing ? parseLayout(existing.attributes) : [];
    const changes: DraftChange[] = [];
    const notFound: string[] = [];
    for (const ref of input.remove ?? []) {
      if (!existing) break;
      const lower = ref.trim().toLowerCase();
      const hit = layout.find(
        (w) => w.id === ref || widgetTitle(w).toLowerCase() === lower,
      );
      if (!hit) {
        notFound.push(ref);
        continue;
      }
      layout = layout.filter((w) => w.id !== hit.id);
      changes.push({ op: "remove", type: hit.type, title: widgetTitle(hit) });
    }
    for (const { widget, channelName } of added) {
      layout.push(widget);
      changes.push({
        op: "add",
        type: widget.type,
        title: widgetTitle(widget),
        channel: channelName,
        measurements: measurementsOf(widget),
      });
    }
    if (added.length === 0 && changes.length === 0)
      throw new ToolError(
        "NO_VALID_WIDGETS",
        `No widget could be built. ${skipped.map((s) => s.reason).join(" ")}`.trim(),
      );
    if (layout.length > MAX_LAYOUT_WIDGETS)
      throw new ToolError(
        "TOO_MANY_WIDGETS",
        `A dashboard may hold at most ${MAX_LAYOUT_WIDGETS} widgets.`,
      );
    // Names of channels already on the dashboard, for the preview card.
    if (layout.some((w) => "channelId" in w && !channels[w.channelId])) {
      const { resources } = await call.deps.gql<{
        resources: { items: Channel[] };
      }>({
        query: CHANNELS_QUERY,
        variables: { tenantId: workspaceId, limit: 200, offset: 0 },
      });
      for (const channel of resources.items)
        if (layout.some((w) => "channelId" in w && w.channelId === channel.id))
          channels[channel.id] ??= channelLabel(channel);
    }

    const draft = drafts.put(
      {
        userId: call.ctx.entityId,
        workspaceId,
        mode: existing ? "update" : "create",
        title,
        dashboardId: existing?.id ?? null,
        baseUpdatedAt: existing
          ? (existing.updatedAt ?? existing.createdAt)
          : null,
        layout,
        changes,
        channels,
      },
      call.deps.now(),
    );
    const canSave = call.access?.can.manage === true;
    // A plain JSON copy: the result sanitizer drops any object or array it
    // meets a second time (layout widgets, measurement lists).
    return JSON.parse(
      JSON.stringify({
        draftId: draft.id,
        mode: draft.mode,
        title,
        ...(existing ? { dashboard: { id: existing.id, name: title } } : {}),
        widgetCount: layout.length,
        changes,
        skipped,
        ...(notes.length ? { adjusted: notes } : {}),
        ...(notFound.length ? { removeNotFound: notFound } : {}),
        canSave,
        expiresAt: new Date(draft.expiresAt).toISOString(),
        layout,
        channels,
        note: canSave
          ? existing
            ? `Nothing is changed yet. The app shows the user the changes to ${title} with "Apply changes" and "Discard". Say a draft change is ready and that "Apply changes" saves it; never say it was created or changed, and do not mention a Create button.`
            : `Nothing is saved yet. The app shows the user a preview with "Create dashboard" and "Discard". Say a draft is ready and that "Create dashboard" saves it; never say it was created.`
          : "Nothing is saved. The user's role (Viewer) cannot save dashboards; the preview says so. Do not tell the user to click Create or Apply.",
      }),
    );
  },
};

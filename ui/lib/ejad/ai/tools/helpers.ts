// Helpers shared by the AI tools: finding a device, channel or group in the
// workspace by id or name, time ranges, and shaping messages for the model.

import { z } from "zod";
import {
  DEFAULT_RANGE_MS,
  MAX_RANGE_DAYS,
  MAX_RANGE_MS,
  SUMMARY_ROW_THRESHOLD,
} from "@/lib/ejad/ai/config";
import { type ToolCall, ToolError } from "@/lib/ejad/ai/tools/types";
import {
  CHANNEL_QUERY,
  CHANNELS_BY_ROUTE_QUERY,
  CHANNELS_SEARCH_QUERY,
  type Channel,
  channelLabel,
  channelRoute,
  RESOURCE_KIND_CHANNEL,
} from "@/lib/ejad/channels";
import {
  DEVICE_BY_EXTERNAL_ID_QUERY,
  DEVICE_QUERY,
  DEVICES_QUERY,
  type Device,
  deviceTags,
  MAGISTRALA_KIND_DEVICE,
} from "@/lib/ejad/devices";
import {
  descendantIds,
  fetchAllObjectGroups,
  type ObjectGroup,
} from "@/lib/ejad/groups";
import { isUuid, messageDate, type ReaderMessage } from "@/lib/ejad/messages";
import { storeState } from "@/lib/ejad/store-messages";

/** Whether a group filter also covers the groups below it. */
export const includeChildGroupsField = z
  .boolean()
  .optional()
  .describe(
    "With group: also include devices in the groups below it. Default true; false = only devices directly in the group.",
  );

/** Optional workspace override on every workspace tool. */
export const workspaceField = z
  .guid()
  .optional()
  .describe(
    "Workspace ID. Leave out to use the user's selected workspace (see list_workspaces).",
  );

export function requireWorkspace(call: ToolCall): string {
  if (!call.workspaceId)
    throw new ToolError("NO_WORKSPACE", "No workspace is selected.");
  return call.workspaceId;
}

// --- Finding things ----------------------------------------------------------

export async function resolveChannel(
  call: ToolCall,
  ref: string,
): Promise<Channel> {
  const tenantId = requireWorkspace(call);
  const { gql } = call.deps;
  const value = ref.trim();
  let found: Channel[] = [];
  if (isUuid(value)) {
    const { resource } = await gql<{ resource: Channel | null }>({
      query: CHANNEL_QUERY,
      variables: { id: value },
    }).catch(() => ({ resource: null }));
    if (resource) found = [resource];
  } else {
    const { resources } = await gql<{ resources: { items: Channel[] } }>({
      query: CHANNELS_BY_ROUTE_QUERY,
      variables: { tenantId, attributes: { route: value } },
    });
    found = resources.items;
    if (found.length === 0) {
      const search = await gql<{ resources: { items: Channel[] } }>({
        query: CHANNELS_SEARCH_QUERY,
        variables: { tenantId, q: value },
      });
      const lower = value.toLowerCase();
      found = search.resources.items.filter(
        (c) => c.name?.toLowerCase() === lower,
      );
    }
  }
  found = found.filter(
    (c) => c.kind === RESOURCE_KIND_CHANNEL && c.tenantId === tenantId,
  );
  if (found.length === 0)
    throw new ToolError("NOT_FOUND", "No such channel in this workspace.");
  if (found.length > 1)
    throw new ToolError(
      "AMBIGUOUS",
      "Several channels match; use the channel ID.",
    );
  call.targets.add(found[0].id);
  return found[0];
}

export async function resolveDevice(
  call: ToolCall,
  ref: string,
): Promise<Device> {
  const tenantId = requireWorkspace(call);
  const { gql } = call.deps;
  const value = ref.trim();
  let found: Device[] = [];
  if (isUuid(value)) {
    const { entity } = await gql<{ entity: Device | null }>({
      query: DEVICE_QUERY,
      variables: { id: value },
    }).catch(() => ({ entity: null }));
    if (entity) found = [entity];
  } else {
    const { entities } = await gql<{ entities: { items: Device[] } }>({
      query: DEVICES_QUERY,
      variables: { tenantId, q: value, limit: 100 },
    });
    const lower = value.toLowerCase();
    found = entities.items.filter((d) => d.name.toLowerCase() === lower);
  }
  found = found.filter(
    (d) => d.kind === MAGISTRALA_KIND_DEVICE && d.tenantId === tenantId,
  );
  if (found.length === 0)
    throw new ToolError("NOT_FOUND", "No such device in this workspace.");
  if (found.length > 1)
    throw new ToolError(
      "AMBIGUOUS",
      "Several devices match; use the device ID.",
    );
  call.targets.add(found[0].id);
  return found[0];
}

/** Most groups one subtree filter queries (the group and its descendants). */
export const MAX_SUBTREE_GROUPS = 50;
/** Most devices a subtree filter collects before it stops. */
export const MAX_SUBTREE_DEVICES = 1000;
const DEVICE_PAGE = 100;

/**
 * The group `ref` and, with `includeChildren` (the default), every group
 * below it. Atom's parentGroupId filter matches direct members only, so
 * "devices in Ground Floor" must also ask Kitchen, Entrance and the rest.
 */
export async function resolveGroupSubtree(
  call: ToolCall,
  ref: string,
  includeChildren = true,
): Promise<{ group: ObjectGroup; groupIds: string[]; complete: boolean }> {
  const tenantId = requireWorkspace(call);
  const groups = await fetchAllObjectGroups(call.deps.gql, tenantId);
  const value = ref.trim();
  const lower = value.toLowerCase();
  const found = isUuid(value)
    ? groups.filter((g) => g.id === value)
    : groups.filter((g) => g.name.toLowerCase() === lower);
  if (found.length === 0)
    throw new ToolError("NOT_FOUND", "No such group in this workspace.");
  if (found.length > 1)
    throw new ToolError("AMBIGUOUS", "Several groups match; use the group ID.");
  const group = found[0];
  call.targets.add(group.id);
  const all = includeChildren
    ? [group.id, ...descendantIds(groups, group.id)]
    : [group.id];
  return {
    group,
    groupIds: all.slice(0, MAX_SUBTREE_GROUPS),
    complete: all.length <= MAX_SUBTREE_GROUPS,
  };
}

/**
 * Devices directly in any of `groupIds`, without duplicates (a device may
 * be in several groups), newest first. `complete` is false when a cap cut
 * the collection short.
 */
export async function devicesInGroups(
  call: ToolCall,
  groupIds: string[],
  filters: { status?: string; q?: string; externalId?: string },
): Promise<{ devices: Device[]; complete: boolean }> {
  const tenantId = requireWorkspace(call);
  const { gql } = call.deps;
  const byId = new Map<string, Device>();
  let complete = true;
  for (const parentGroupId of groupIds) {
    if (filters.externalId) {
      const exact = await gql<{ entities: { items: Device[] } }>({
        query: DEVICE_BY_EXTERNAL_ID_QUERY,
        variables: {
          tenantId,
          externalId: filters.externalId,
          status: filters.status,
          parentGroupId,
        },
      });
      for (const d of exact.entities.items) byId.set(d.id, d);
    }
    for (let offset = 0; ; offset += DEVICE_PAGE) {
      if (byId.size >= MAX_SUBTREE_DEVICES) {
        complete = false;
        break;
      }
      const { entities } = await gql<{
        entities: { total: number; items: Device[] };
      }>({
        query: DEVICES_QUERY,
        variables: {
          tenantId,
          status: filters.status,
          q: filters.q,
          parentGroupId,
          limit: DEVICE_PAGE,
          offset,
        },
      });
      for (const d of entities.items) byId.set(d.id, d);
      if (
        entities.items.length < DEVICE_PAGE ||
        offset + entities.items.length >= entities.total
      )
        break;
    }
  }
  const devices = [...byId.values()]
    .filter((d) => d.kind === MAGISTRALA_KIND_DEVICE && d.tenantId === tenantId)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { devices, complete };
}

// --- Shapes the model sees -----------------------------------------------------

export function deviceRow(device: Device) {
  return {
    id: device.id,
    name: device.name,
    externalId: device.externalId,
    status: device.status,
    tags: deviceTags(device),
    groupIds: device.objectGroupIds ?? [],
    createdAt: device.createdAt,
  };
}

export function channelRow(channel: Channel) {
  return {
    id: channel.id,
    name: channelLabel(channel),
    route: channelRoute(channel) || null,
    storesMessages: storeState(channel).enabled,
    groupIds: channel.objectGroupIds ?? [],
  };
}

export function messageRow(message: ReaderMessage) {
  const value =
    message.value ??
    message.bool_value ??
    message.string_value ??
    message.data_value ??
    message.sum ??
    null;
  return {
    time: messageDate(message.time)?.toISOString() ?? null,
    name: message.name ?? null,
    value,
    unit: message.unit ?? null,
    publisher: message.publisher ?? null,
    ...(message.subtopic ? { subtopic: message.subtopic } : {}),
  };
}

/**
 * How long before `now` a reading was, for the model: it must say how old
 * the latest reading is instead of judging the time itself.
 */
export function readingAge(
  time: string | null,
  now: number,
): { ago: string; minutesAgo: number } | Record<string, never> {
  const at = time ? Date.parse(time) : Number.NaN;
  if (!Number.isFinite(at)) return {};
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  let ago: string;
  if (minutes < 1) ago = "less than a minute ago";
  else if (minutes < 60) ago = `${minutes} min ago`;
  else if (minutes < 48 * 60) {
    const h = Math.floor(minutes / 60);
    const m = minutes % 60;
    ago = m ? `${h} h ${m} min ago` : `${h} h ago`;
  } else ago = `${Math.floor(minutes / 1440)} days ago`;
  return { ago, minutesAgo: minutes };
}

/**
 * The latest message per measurement name AND publishing device: two
 * devices sending "power" on one channel are two rows, never one.
 */
export function latestByPublisher(messages: ReaderMessage[]): ReaderMessage[] {
  const seen = new Map<string, ReaderMessage>();
  for (const message of messages) {
    const key = `${message.name ?? ""}\u0000${message.publisher ?? ""}`;
    const current = seen.get(key);
    if (!current || (message.time ?? 0) > (current.time ?? 0))
      seen.set(key, message);
  }
  return [...seen.values()];
}

export type MeasurementSummary = {
  name: string;
  unit: string | null;
  count: number;
  numericCount: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  latest: ReturnType<typeof messageRow> | null;
  /** Boolean measurements only: how many readings were true (alarms). */
  trueCount?: number;
  /** With `now`: how long ago the latest reading was. */
  ago?: string;
  minutesAgo?: number;
};

/** Per-measurement count, min/max/avg of numeric values, and the latest. */
export function summarizeMessages(
  messages: ReaderMessage[],
  now?: number,
): MeasurementSummary[] {
  const byName = new Map<
    string,
    MeasurementSummary & {
      sum: number;
      latestTime: number;
      bools: number;
      trues: number;
    }
  >();
  for (const message of messages) {
    const name = message.name ?? "";
    let entry = byName.get(name);
    if (!entry) {
      entry = {
        name,
        unit: message.unit ?? null,
        count: 0,
        numericCount: 0,
        min: null,
        max: null,
        avg: null,
        latest: null,
        sum: 0,
        latestTime: Number.NEGATIVE_INFINITY,
        bools: 0,
        trues: 0,
      };
      byName.set(name, entry);
    }
    entry.count += 1;
    const n = message.value ?? message.sum;
    if (typeof n === "number" && Number.isFinite(n)) {
      entry.numericCount += 1;
      entry.sum += n;
      entry.min = entry.min === null ? n : Math.min(entry.min, n);
      entry.max = entry.max === null ? n : Math.max(entry.max, n);
    }
    if (typeof message.bool_value === "boolean") {
      entry.bools += 1;
      if (message.bool_value) entry.trues += 1;
    }
    const time = messageDate(message.time)?.getTime() ?? 0;
    if (time >= entry.latestTime) {
      entry.latestTime = time;
      entry.latest = messageRow(message);
    }
  }
  return [...byName.values()].map(
    ({ sum, latestTime: _t, bools, trues, ...entry }) => ({
      ...entry,
      avg:
        entry.numericCount > 0
          ? Math.round((sum / entry.numericCount) * 1e6) / 1e6
          : null,
      ...(bools > 0 ? { trueCount: trues } : {}),
      ...(now !== undefined ? readingAge(entry.latest?.time ?? null, now) : {}),
    }),
  );
}

/**
 * Message rows as-is when few, else a per-measurement summary. `total` is
 * the reader's count for the whole query, which may exceed what was read.
 */
export function messagesResult(
  messages: ReaderMessage[],
  total: number,
  threshold = SUMMARY_ROW_THRESHOLD,
) {
  const complete = total <= messages.length;
  if (messages.length <= threshold)
    return {
      total,
      returned: messages.length,
      complete,
      messages: messages.map(messageRow),
    };
  return {
    total,
    summarisedRows: messages.length,
    complete,
    summary: summarizeMessages(messages),
    note: "Too many rows to list; per-measurement summary of the rows read.",
  };
}

// --- Time ranges -------------------------------------------------------------

/**
 * Checked [from, to] in ms. Missing ends default to now and 24 hours back;
 * the range may not exceed MAX_RANGE_DAYS or end in the future by much.
 */
export function timeRange(
  input: { from?: string; to?: string },
  nowMs: number,
): { fromMs: number; toMs: number } {
  const parse = (value: string | undefined, label: string) => {
    if (value === undefined) return null;
    const ms = Date.parse(value);
    if (Number.isNaN(ms))
      throw new ToolError("BAD_REQUEST", `${label} is not a valid ISO time.`);
    return ms;
  };
  const to = parse(input.to, "to");
  const from = parse(input.from, "from");
  const toMs =
    to ?? (from !== null ? Math.min(from + DEFAULT_RANGE_MS, nowMs) : nowMs);
  const fromMs = from ?? toMs - DEFAULT_RANGE_MS;
  if (fromMs >= toMs)
    throw new ToolError("BAD_REQUEST", "from must be before to.");
  if (toMs - fromMs > MAX_RANGE_MS)
    throw new ToolError(
      "RANGE_TOO_LONG",
      `The time range may be at most ${MAX_RANGE_DAYS} days.`,
    );
  return { fromMs, toMs };
}

export function nanos(ms: number): string {
  return (BigInt(Math.trunc(ms)) * BigInt(1_000_000)).toString();
}

// --- Presentation (in-app chat only) ------------------------------------------

/** Most measurements and points per measurement in one chart. */
export const CHART_MAX_SERIES = 6;
export const CHART_MAX_POINTS = 60;

export type ChartSeries = {
  name: string;
  unit: string | null;
  /** [time in ms, value], oldest first; bucket averages when downsampled. */
  points: [number, number][];
};

/**
 * Numeric values per measurement, averaged into at most `maxPoints` equal
 * time buckets between `fromMs` and `toMs`. For the browser's chart only:
 * the model gets the summary, never these points.
 */
export function chartSeries(
  messages: ReaderMessage[],
  fromMs: number,
  toMs: number,
  maxSeries = CHART_MAX_SERIES,
  maxPoints = CHART_MAX_POINTS,
): ChartSeries[] {
  const byName = new Map<
    string,
    { unit: string | null; raw: [number, number][] }
  >();
  for (const message of messages) {
    const value = message.value ?? message.sum;
    const time = messageDate(message.time)?.getTime();
    if (typeof value !== "number" || !Number.isFinite(value) || !time) continue;
    const name = message.name ?? "";
    let entry = byName.get(name);
    if (!entry) {
      if (byName.size >= maxSeries) continue;
      entry = { unit: message.unit ?? null, raw: [] };
      byName.set(name, entry);
    }
    entry.raw.push([time, value]);
  }
  const span = Math.max(1, toMs - fromMs);
  const width = span / maxPoints;
  return [...byName.entries()].map(([name, { unit, raw }]) => {
    raw.sort((a, b) => a[0] - b[0]);
    if (raw.length <= maxPoints) return { name, unit, points: raw };
    const buckets = new Map<number, { t: number; sum: number; n: number }>();
    for (const [t, v] of raw) {
      const index = Math.min(
        maxPoints - 1,
        Math.max(0, Math.floor((t - fromMs) / width)),
      );
      const bucket = buckets.get(index) ?? { t: 0, sum: 0, n: 0 };
      bucket.t += t;
      bucket.sum += v;
      bucket.n += 1;
      buckets.set(index, bucket);
    }
    const points = [...buckets.entries()]
      .sort(([a], [b]) => a - b)
      .map(
        ([, b]) =>
          [Math.round(b.t / b.n), Math.round((b.sum / b.n) * 1e4) / 1e4] as [
            number,
            number,
          ],
      );
    return { name, unit, points };
  });
}

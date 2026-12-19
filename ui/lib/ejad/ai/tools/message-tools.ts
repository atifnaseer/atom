// AI tools that read stored messages through the Magistrala message reader,
// as the user. Ranges are capped at MAX_RANGE_DAYS and rows at the tool row
// limit; big results come back summarised.

import { z } from "zod";
import { MAX_RANGE_MS } from "@/lib/ejad/ai/config";
import {
  chartSeries,
  deviceRow,
  devicesInGroups,
  includeChildGroupsField,
  latestByPublisher,
  messageRow,
  messagesResult,
  nanos,
  readingAge,
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  resolveGroupSubtree,
  summarizeMessages,
  timeRange,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import { type ToolDefinition, ToolError } from "@/lib/ejad/ai/tools/types";
import {
  CHANNELS_QUERY,
  type Channel,
  channelLabel,
} from "@/lib/ejad/channels";
import { DEVICES_QUERY, type Device } from "@/lib/ejad/devices";
import {
  AGGREGATION_INTERVALS,
  EMPTY_FILTERS,
  filtersToParams,
  MESSAGE_AGGREGATIONS,
  messageDate,
  READER_MAX_LIMIT,
  type ReaderMessage,
  readerParams,
} from "@/lib/ejad/messages";
import { storeState } from "@/lib/ejad/store-messages";

const channelField = z
  .string()
  .min(1)
  .describe("Channel ID, route or exact name.");

/** Recent messages scanned to find the latest value of each measurement. */
const LATEST_SCAN = 100;
const MAX_NAMES = 20;

function readerParamsOrThrow(params: URLSearchParams) {
  const checked = readerParams(params);
  if (typeof checked === "string") throw new ToolError("BAD_REQUEST", checked);
  return checked;
}

// --- get_latest_values -------------------------------------------------------

const latestInput = z
  .object({
    workspace_id: workspaceField,
    channel: channelField,
    names: z
      .array(z.string().min(1).max(100))
      .max(MAX_NAMES)
      .optional()
      .describe("Measurement names (SenML n). Leave out for all recent ones."),
  })
  .strict();

export const getLatestValues: ToolDefinition<z.infer<typeof latestInput>> = {
  name: "get_latest_values",
  description:
    "Latest stored value of each measurement on a channel (or of the named ones), with unit, time and publishing device.",
  input: latestInput,
  ability: "view",
  async handler(input, call) {
    const workspaceId = requireWorkspace(call);
    const channel = await resolveChannel(call, input.channel);
    const read = (params: Record<string, string>) =>
      call.deps.readMessages({
        workspaceId,
        channelId: channel.id,
        params: readerParamsOrThrow(new URLSearchParams(params)),
        signal: call.ctx.signal,
      });
    let latest: ReturnType<typeof messageRow>[];
    if (input.names?.length) {
      const pages = await Promise.all(
        [...new Set(input.names)].map((name) => read({ name, limit: "1" })),
      );
      latest = pages.flatMap((page) => page.messages.map(messageRow));
    } else {
      const page = await read({ limit: String(LATEST_SCAN) });
      latest = latestByPublisher(page.messages).map(messageRow);
    }
    const now = call.deps.now();
    return {
      channel: { id: channel.id, name: channelLabel(channel) },
      storesMessages: storeState(channel).enabled,
      values: latest
        .slice(0, call.deps.maxRows)
        .map((row) => ({ ...row, ...readingAge(row.time, now) })),
    };
  },
};

// --- list_measurements -------------------------------------------------------

/** Channels one list_measurements call looks at. */
const MEASUREMENTS_MAX_CHANNELS = 10;

const measurementsInput = z
  .object({
    workspace_id: workspaceField,
    channel: channelField
      .optional()
      .describe(
        "Only this channel (ID, route or exact name). Leave out for every channel that stores messages.",
      ),
    device: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only what this device (ID or exact name) published; channels without its readings are left out.",
      ),
  })
  .strict();

export const listMeasurements: ToolDefinition<
  z.infer<typeof measurementsInput>
> = {
  name: "list_measurements",
  description:
    "What data exists: for each channel that stores messages, the measurement names (SenML n) recently stored, with the device that published them, unit, latest value, its time and how long ago that was. Pass `device` to see only one device's readings. Use the channel name and the exact measurement name from here in query_messages.",
  input: measurementsInput,
  ability: "view",
  async handler(input, call) {
    const workspaceId = requireWorkspace(call);
    let channels: Channel[];
    if (input.channel) channels = [await resolveChannel(call, input.channel)];
    else {
      const { resources } = await call.deps.gql<{
        resources: { items: Channel[] };
      }>({
        query: CHANNELS_QUERY,
        variables: { tenantId: workspaceId, limit: 200, offset: 0 },
      });
      channels = resources.items.filter((c) => storeState(c).enabled);
    }
    const device = input.device
      ? await resolveDevice(call, input.device)
      : null;
    const now = call.deps.now();
    // Every reading is named with the device that published it, so one
    // device's values are never read as another's on a shared channel.
    const names = await call.deps
      .gql<{ entities: { items: Device[] } }>({
        query: DEVICES_QUERY,
        variables: { tenantId: workspaceId, limit: 200, offset: 0 },
      })
      .then((r) => new Map(r.entities.items.map((d) => [d.id, d.name])))
      .catch(() => new Map<string, string>());
    const checked = channels.slice(0, MEASUREMENTS_MAX_CHANNELS);
    const out = [];
    for (const channel of checked) {
      call.targets.add(channel.id);
      let measurements: {
        name: string | null;
        device: string | null;
        unit: string | null;
        latestValue: unknown;
        latestTime: string | null;
        ago?: string;
        minutesAgo?: number;
      }[] = [];
      let readable = true;
      try {
        const page = await call.deps.readMessages({
          workspaceId,
          channelId: channel.id,
          params: readerParamsOrThrow(
            new URLSearchParams({
              limit: String(LATEST_SCAN),
              ...(device ? { publisher: device.id } : {}),
            }),
          ),
          signal: call.ctx.signal,
        });
        measurements = latestByPublisher(
          device
            ? page.messages.filter((m) => m.publisher === device.id)
            : page.messages,
        )
          .map(messageRow)
          .slice(0, MAX_NAMES)
          .map((row) => ({
            name: row.name,
            device: row.publisher
              ? (names.get(row.publisher) ?? row.publisher)
              : null,
            unit: row.unit,
            latestValue: row.value,
            latestTime: row.time,
            ...readingAge(row.time, now),
          }));
      } catch {
        readable = false;
      }
      if (device && readable && measurements.length === 0) continue;
      out.push({
        channel: channelLabel(channel),
        channelId: channel.id,
        storesMessages: storeState(channel).enabled,
        ...(readable ? {} : { unreadable: true }),
        measurements,
      });
    }
    return {
      now: new Date(now).toISOString(),
      ...(device ? { device: { id: device.id, name: device.name } } : {}),
      note: "Each value belongs only to the device in its `device` field. `ago` is how old the latest reading is: say it, and never call a device still reporting when its latest reading is old.",
      channels: out,
      truncated: channels.length > checked.length,
    };
  },
};

// --- query_messages ----------------------------------------------------------

const queryInput = z
  .object({
    workspace_id: workspaceField,
    channel: channelField,
    name: z.string().min(1).max(100).optional().describe("Measurement name."),
    publisher: z.guid().optional().describe("Publishing device ID."),
    from: z
      .string()
      .optional()
      .describe("ISO start time. Default: 24 hours before `to`."),
    to: z.string().optional().describe("ISO end time. Default: now."),
    aggregation: z
      .enum(MESSAGE_AGGREGATIONS)
      .optional()
      .describe("Aggregate values per interval."),
    interval: z
      .enum(AGGREGATION_INTERVALS)
      .optional()
      .describe("Aggregation bucket, default 1h."),
    limit: z.number().int().min(1).optional(),
  })
  .strict();

export const queryMessages: ToolDefinition<z.infer<typeof queryInput>> = {
  name: "query_messages",
  description:
    "Stored messages on a channel in a time range (at most 31 days), optionally by measurement name and publishing device, optionally aggregated (min, max, avg, sum, count per interval). Large results come back as per-measurement count, min, max, avg and latest.",
  input: queryInput,
  ability: "view",
  async handler(input, call) {
    const workspaceId = requireWorkspace(call);
    const now = call.deps.now();
    const { fromMs, toMs } = timeRange(input, now);
    if (input.publisher) call.targets.add(input.publisher);
    const channel = await resolveChannel(call, input.channel);
    const params = filtersToParams(
      {
        ...EMPTY_FILTERS,
        name: input.name ?? "",
        publisher: input.publisher ?? "",
        from: new Date(fromMs).toISOString(),
        to: new Date(toMs).toISOString(),
        aggregation: input.aggregation ?? "",
        interval: input.interval ?? "1h",
      },
      new Date(now),
    );
    if (typeof params === "string") throw new ToolError("BAD_REQUEST", params);
    const limit = Math.min(
      input.limit ?? call.deps.maxRows,
      call.deps.maxRows,
      READER_MAX_LIMIT,
    );
    // The chat summarises for the model, so it reads a full reader page:
    // averages over an hour of readings then cover every reading.
    const presentation = call.ctx.presentation === true;
    params.set("limit", String(presentation ? READER_MAX_LIMIT : limit));
    const page = await call.deps.readMessages({
      workspaceId,
      channelId: channel.id,
      params: readerParamsOrThrow(params),
      signal: call.ctx.signal,
    });
    return {
      channel: { id: channel.id, name: channelLabel(channel) },
      from: new Date(fromMs).toISOString(),
      to: new Date(toMs).toISOString(),
      ...(input.aggregation
        ? { aggregation: input.aggregation, interval: input.interval ?? "1h" }
        : {}),
      ...messagesResult(page.messages.slice(0, limit), page.total),
      ...(presentation
        ? {
            presentation: {
              rowsRead: page.messages.length,
              complete: page.total <= page.messages.length,
              readFrom: oldestTime(page.messages),
              summary: summarizeMessages(page.messages, now),
              series: chartSeries(page.messages, fromMs, toMs),
            },
          }
        : {}),
    };
  },
};

/** The oldest reading's time (ISO), i.e. where a partial read starts. */
function oldestTime(messages: ReaderMessage[]): string | null {
  let oldest = Number.POSITIVE_INFINITY;
  for (const message of messages) {
    const time = messageDate(message.time)?.getTime();
    if (time !== undefined && time < oldest) oldest = time;
  }
  return Number.isFinite(oldest) ? new Date(oldest).toISOString() : null;
}

// --- list_silent_devices -----------------------------------------------------

/** Devices and channels one call looks at, and extra per-device checks. */
const SILENT_MAX_DEVICES = 500;
const SILENT_MAX_CHANNELS = 25;
const SILENT_MAX_PROBES = 100;
const DEVICE_PAGE = 100;

const silentInput = z
  .object({
    workspace_id: workspaceField,
    minutes: z
      .number()
      .int()
      .min(1)
      .max(MAX_RANGE_MS / 60_000)
      .describe("Silent = no stored message in the last this many minutes."),
    group: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only devices in this group (group ID or exact name); see include_child_groups.",
      ),
    include_child_groups: includeChildGroupsField,
    limit: z.number().int().min(1).optional(),
  })
  .strict();

export const listSilentDevices: ToolDefinition<z.infer<typeof silentInput>> = {
  name: "list_silent_devices",
  description:
    "Enabled devices with no stored message in the last N minutes, on any channel that stores messages. Devices that only publish to channels without storage always look silent.",
  input: silentInput,
  ability: "view",
  async handler(input, call) {
    const workspaceId = requireWorkspace(call);
    const { gql, readMessages, maxRows } = call.deps;
    const devices: Device[] = [];
    let deviceTotal = 0;
    if (input.group) {
      // The group and, by default, every group below it.
      const subtree = await resolveGroupSubtree(
        call,
        input.group,
        input.include_child_groups ?? true,
      );
      const found = await devicesInGroups(call, subtree.groupIds, {
        status: "active",
      });
      devices.push(...found.devices);
      deviceTotal =
        found.complete && subtree.complete
          ? found.devices.length
          : Number.POSITIVE_INFINITY;
    } else {
      for (
        let offset = 0;
        devices.length < SILENT_MAX_DEVICES;
        offset += DEVICE_PAGE
      ) {
        const { entities } = await gql<{
          entities: { total: number; items: Device[] };
        }>({
          query: DEVICES_QUERY,
          variables: {
            tenantId: workspaceId,
            status: "active",
            limit: DEVICE_PAGE,
            offset,
          },
        });
        deviceTotal = entities.total;
        devices.push(...entities.items);
        if (
          entities.items.length < DEVICE_PAGE ||
          devices.length >= deviceTotal
        )
          break;
      }
    }
    devices.splice(SILENT_MAX_DEVICES);

    const { resources } = await gql<{ resources: { items: Channel[] } }>({
      query: CHANNELS_QUERY,
      variables: { tenantId: workspaceId, limit: 200, offset: 0 },
    });
    const stored = resources.items.filter((c) => storeState(c).enabled);
    const channels = stored.slice(0, SILENT_MAX_CHANNELS);
    const from = nanos(call.deps.now() - input.minutes * 60_000);

    const heard = new Set<string>();
    const partial: string[] = [];
    let complete =
      devices.length >= deviceTotal && channels.length === stored.length;
    for (const channel of channels) {
      try {
        const page = await readMessages({
          workspaceId,
          channelId: channel.id,
          params: new URLSearchParams({
            from,
            limit: String(READER_MAX_LIMIT),
          }),
          signal: call.ctx.signal,
        });
        for (const m of page.messages) if (m.publisher) heard.add(m.publisher);
        if (page.total > page.messages.length) partial.push(channel.id);
      } catch {
        complete = false;
      }
    }
    // A busy channel may hide a device beyond the first page: ask the
    // reader about each unheard device on those channels directly.
    let probes = 0;
    for (const device of devices) {
      if (heard.has(device.id) || partial.length === 0) continue;
      for (const channelId of partial) {
        if (probes >= SILENT_MAX_PROBES) {
          complete = false;
          break;
        }
        probes += 1;
        const page = await readMessages({
          workspaceId,
          channelId,
          params: new URLSearchParams({
            from,
            publisher: device.id,
            limit: "1",
          }),
          signal: call.ctx.signal,
        }).catch(() => null);
        if (page === null) complete = false;
        else if (page.total > 0) {
          heard.add(device.id);
          break;
        }
      }
    }

    const silent = devices.filter((d) => !heard.has(d.id));
    const limit = Math.min(input.limit ?? maxRows, maxRows);
    return {
      windowMinutes: input.minutes,
      checkedDevices: devices.length,
      storedChannels: stored.length,
      checkedChannels: channels.length,
      silentCount: silent.length,
      truncated: silent.length > limit,
      complete,
      silent: silent.slice(0, limit).map(deviceRow),
      ...(stored.length === 0
        ? { note: "No channel stores messages, so every device looks silent." }
        : {}),
    };
  },
};

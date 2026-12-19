// Which devices publish and subscribe on which channel, for the AI tools.
// The same direct-policy view the Connections tabs and sendDeviceSenml use
// (lib/ejad/connections.ts), read as the user.

import { z } from "zod";
import {
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import type { ToolCall, ToolDefinition } from "@/lib/ejad/ai/tools/types";
import {
  CHANNELS_QUERY,
  type Channel,
  channelLabel,
} from "@/lib/ejad/channels";
import {
  connectionsFromPolicies,
  listChannelPolicies,
} from "@/lib/ejad/connections";
import { DEVICES_QUERY, type Device } from "@/lib/ejad/devices";

/** Channels one list_connections call looks at. */
const MAX_CHANNELS = 25;
const DEVICE_PAGE = 200;

export type ChannelConnections = {
  channel: string;
  channelId: string;
  publishers: { id: string; name: string }[];
  subscribers: { id: string; name: string }[];
};

/** Device names by id for the workspace (first page; ids stay otherwise). */
async function deviceNames(call: ToolCall): Promise<Map<string, string>> {
  const { entities } = await call.deps.gql<{ entities: { items: Device[] } }>({
    query: DEVICES_QUERY,
    variables: {
      tenantId: requireWorkspace(call),
      limit: DEVICE_PAGE,
      offset: 0,
    },
  });
  return new Map(entities.items.map((d) => [d.id, d.name]));
}

/** Publishers and subscribers of one channel. */
export async function channelConnections(
  call: ToolCall,
  channel: Channel,
  names?: Map<string, string>,
): Promise<ChannelConnections> {
  const tenantId = requireWorkspace(call);
  const policies = await listChannelPolicies(
    call.deps.gql,
    tenantId,
    channel.id,
  );
  const rows = connectionsFromPolicies(policies).filter(
    (row) => row.channelId === channel.id,
  );
  const byId = names ?? (await deviceNames(call));
  const named = (id: string) => ({ id, name: byId.get(id) ?? id });
  return {
    channel: channelLabel(channel),
    channelId: channel.id,
    publishers: rows.filter((r) => r.publish).map((r) => named(r.deviceId)),
    subscribers: rows.filter((r) => r.subscribe).map((r) => named(r.deviceId)),
  };
}

const connectionsInput = z
  .object({
    workspace_id: workspaceField,
    channel: z
      .string()
      .min(1)
      .optional()
      .describe("Only this channel (ID, route or exact name)."),
    device: z
      .string()
      .min(1)
      .optional()
      .describe(
        "One device (ID or exact name): the channels it subscribes on (where it is controlled, with the devices that may send it commands) and publishes on.",
      ),
  })
  .strict();

export const listConnections: ToolDefinition<z.infer<typeof connectionsInput>> =
  {
    name: "list_connections",
    description:
      "Which devices may publish and which subscribe on each channel. A device is controlled by publishing a command on a channel it subscribes to; the sender must be a device that publishes on that channel.",
    input: connectionsInput,
    ability: "view",
    async handler(input, call) {
      const tenantId = requireWorkspace(call);
      let channels: Channel[];
      if (input.channel) channels = [await resolveChannel(call, input.channel)];
      else {
        const { resources } = await call.deps.gql<{
          resources: { items: Channel[] };
        }>({
          query: CHANNELS_QUERY,
          variables: { tenantId, limit: 200, offset: 0 },
        });
        channels = resources.items;
      }
      const device = input.device
        ? await resolveDevice(call, input.device)
        : null;
      const names = await deviceNames(call);
      const checked = channels.slice(0, MAX_CHANNELS);
      const out: ChannelConnections[] = [];
      for (const channel of checked) {
        const row = await channelConnections(call, channel, names);
        if (
          device &&
          !row.publishers.some((d) => d.id === device.id) &&
          !row.subscribers.some((d) => d.id === device.id)
        )
          continue;
        call.targets.add(channel.id);
        out.push(row);
      }
      if (device) {
        // The device's own view: where it is controlled (subscribes) and
        // where it reports (publishes), plus who may send it commands.
        const has = (list: { id: string }[]) =>
          list.some((d) => d.id === device.id);
        const subscribesOn = out
          .filter((c) => has(c.subscribers))
          .map((c) => ({
            channel: c.channel,
            channelId: c.channelId,
            commandSenders: c.publishers.filter((p) => p.id !== device.id),
          }));
        return {
          device: { id: device.id, name: device.name },
          subscribesOn,
          publishesOn: out
            .filter((c) => has(c.publishers))
            .map((c) => ({ channel: c.channel, channelId: c.channelId })),
          // Stated as data: a small model does not apply the rule itself.
          reporting:
            subscribesOn.length > 0
              ? "commanded: it is controlled by commands and may report only when commanded, so a long quiet period is expected and not a fault; say when it last reported, and do not suggest checking it for that alone."
              : "own: it subscribes on no channel and reports on its own; if its latest reading is old, it has stopped reporting since then.",
          note: "To control this device, send_command on a channel in subscribesOn (the tool picks the sender from commandSenders).",
          truncated: channels.length > checked.length,
        };
      }
      return {
        channels: out,
        truncated: channels.length > checked.length,
      };
    },
  };

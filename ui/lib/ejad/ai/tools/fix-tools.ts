// Fix actions proposed by diagnose_device (Phase AI-3, C5): connect a device
// to a channel with Publish or Subscribe, and turn Store messages on for a
// channel. They are write tools that never change anything themselves:
//
// - the chat (never the model) calls them with a diagnosis' `fixes`; the
//   runner checks the role and records a pending confirmation, and the user
//   sees the same approval card as for commands;
// - after the user approves (POST /api/ejad/ai/confirmations/[id], audited),
//   the browser makes the change through the existing routes in the user's
//   own session (/api/ejad/connections, /api/ejad/channels/[id]/store), so
//   the Ejad service token stays in the connections route only;
// - the browser then reports the outcome to
//   /api/ejad/ai/confirmations/[id]/result, which checks the real state as
//   the user, uses the approval up and audits the result.
//
// They are `internal`: never offered to the model or to MCP agents.

import { createHash } from "node:crypto";
import { z } from "zod";
import {
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import { type ToolDefinition, ToolError } from "@/lib/ejad/ai/tools/types";
import { channelLabel } from "@/lib/ejad/channels";
import {
  connectionsFromPolicies,
  listChannelPolicies,
} from "@/lib/ejad/connections";
import { storeState } from "@/lib/ejad/store-messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";

export const CONNECT_TOOL = "connect_device";
export const STORE_TOOL = "set_channel_storage";
export const FIX_TOOLS: readonly string[] = [CONNECT_TOOL, STORE_TOOL];

export function isFixTool(name: string): boolean {
  return FIX_TOOLS.includes(name);
}

/** What the approval card shows and the browser performs. */
export type FixSummary =
  | {
      action: "connect";
      device: { id: string; name: string };
      channel: { id: string; name: string };
      type: "publish" | "subscribe";
    }
  | {
      action: "store";
      channel: { id: string; name: string };
      enabled: true;
    };

function fingerprint(value: Record<string, string | boolean>): string {
  return createHash("sha256")
    .update(
      JSON.stringify(
        Object.keys(value)
          .sort()
          .map((k) => [k, value[k]]),
      ),
    )
    .digest("hex");
}

const notHere = () =>
  new ToolError(
    "APPROVE_IN_APP",
    "This fix is applied by the app after the user approves it; it cannot run here.",
  );

/** Whether `deviceId` already holds `type` on the channel, as the user sees it. */
export async function hasConnection(
  gql: GraphqlFn,
  tenantId: string,
  deviceId: string,
  channelId: string,
  type: "publish" | "subscribe",
): Promise<boolean> {
  const policies = await listChannelPolicies(gql, tenantId, channelId);
  return connectionsFromPolicies(policies).some(
    (p) => p.deviceId === deviceId && p.channelId === channelId && p[type],
  );
}

const connectInput = z
  .object({
    workspace_id: workspaceField,
    device: z.string().min(1).describe("Device ID or exact name."),
    channel: z.string().min(1).describe("Channel ID, route or exact name."),
    type: z.enum(["publish", "subscribe"]),
  })
  .strict();

export const connectDevice: ToolDefinition<z.infer<typeof connectInput>> = {
  name: CONNECT_TOOL,
  description:
    "Proposes connecting a device to a channel with Publish or Subscribe. The user approves it in the app.",
  input: connectInput,
  ability: "connect",
  write: true,
  internal: true,
  async prepare(input, call) {
    const tenantId = requireWorkspace(call);
    const device = await resolveDevice(call, input.device);
    const channel = await resolveChannel(call, input.channel);
    const already = await hasConnection(
      call.deps.gql,
      tenantId,
      device.id,
      channel.id,
      input.type,
    ).catch(() => false);
    if (already)
      throw new ToolError(
        "ALREADY_CONNECTED",
        `${device.name} is already connected to ${channelLabel(channel)} with ${input.type === "publish" ? "Publish" : "Subscribe"}.`,
      );
    const summary: FixSummary = {
      action: "connect",
      device: { id: device.id, name: device.name },
      channel: { id: channel.id, name: channelLabel(channel) },
      type: input.type,
    };
    return {
      summary,
      fingerprint: fingerprint({
        deviceId: device.id,
        channelId: channel.id,
        type: input.type,
      }),
      state: summary,
      input: { device: device.id, channel: channel.id, type: input.type },
    };
  },
  async handler() {
    throw notHere();
  },
};

const storeInput = z
  .object({
    workspace_id: workspaceField,
    channel: z.string().min(1).describe("Channel ID, route or exact name."),
    enabled: z.literal(true),
  })
  .strict();

export const setChannelStorage: ToolDefinition<z.infer<typeof storeInput>> = {
  name: STORE_TOOL,
  description:
    "Proposes turning Store messages on for a channel. The user approves it in the app.",
  input: storeInput,
  ability: "manage",
  write: true,
  internal: true,
  async prepare(input, call) {
    requireWorkspace(call);
    const channel = await resolveChannel(call, input.channel);
    if (storeState(channel).enabled)
      throw new ToolError(
        "ALREADY_ON",
        `${channelLabel(channel)} already stores messages.`,
      );
    const summary: FixSummary = {
      action: "store",
      channel: { id: channel.id, name: channelLabel(channel) },
      enabled: true,
    };
    return {
      summary,
      fingerprint: fingerprint({ channelId: channel.id, enabled: true }),
      state: summary,
      input: { channel: channel.id, enabled: true },
    };
  },
  async handler() {
    throw notHere();
  },
};

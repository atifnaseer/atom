// send_command: publishes SenML on a channel as a device, through the same
// path as the Messages page's "Send message" (sendDeviceSenml).
//
// prepare() resolves the channel and device to ids and describes the exact
// command; the runner then checks the role (Operator or Admin), the token
// scope, an approved user confirmation of that exact command (see
// confirmations.ts) and the audit gate, before the handler sends.

import { createHash } from "node:crypto";
import { z } from "zod";
import { channelConnections } from "@/lib/ejad/ai/tools/connection-tools";
import {
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import {
  type ToolCall,
  type ToolDefinition,
  ToolError,
} from "@/lib/ejad/ai/tools/types";
import { type Channel, channelLabel } from "@/lib/ejad/channels";
import type { Device } from "@/lib/ejad/devices";
import type { SenmlRecord } from "@/lib/ejad/messages";
import { SendMessageError, sendDeviceSenml } from "@/lib/ejad/send-message";

export const MAX_SENML_RECORDS = 20;
export const MAX_SENML_BYTES = 4096;
// Magistrala's SenML name rule (as parseSendMessage).
const SENML_NAME = /^[A-Za-z0-9][A-Za-z0-9\-:./_]*$/;

const senmlRecord = z
  .object({
    n: z.string().min(1).max(100).regex(SENML_NAME, "invalid SenML name"),
    u: z.string().min(1).max(32).optional(),
    v: z.number().finite().optional(),
    vs: z.string().max(256).optional(),
    vb: z.boolean().optional(),
    t: z
      .number()
      .finite()
      .optional()
      .describe("Seconds since the epoch; default now."),
  })
  .strict()
  .refine(
    (r) =>
      [r.v !== undefined, r.vs !== undefined, r.vb !== undefined].filter(
        Boolean,
      ).length === 1,
    "each record needs exactly one of v, vs or vb",
  );

const commandInput = z
  .object({
    workspace_id: workspaceField,
    channel: z.string().min(1).describe("Channel ID, route or exact name."),
    device: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Sending device: ID or exact name of a device that PUBLISHES on the channel (see list_connections), never the device being controlled unless it publishes there. Leave out to use the channel's only publisher.",
      ),
    payload: z
      .array(senmlRecord)
      .min(1)
      .max(MAX_SENML_RECORDS)
      .describe('SenML records, e.g. [{"n":"valve","vb":true}].'),
    confirm: z
      .boolean()
      .optional()
      .describe(
        "true only after the user has confirmed this exact command in the app. Without that confirmation nothing is sent and the result is CONFIRMATION_REQUIRED.",
      ),
  })
  .strict();

export type CommandInput = z.infer<typeof commandInput>;

type Prepared = {
  channel: Channel;
  device: Device;
  records: CommandInput["payload"];
};

/** Same JSON for the same records, whatever the key order. */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (k) =>
          `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value);
}

const MAX_LISTED = 5;

function listed(devices: { name: string }[]): string {
  const names = devices.slice(0, MAX_LISTED).map((d) => d.name);
  return devices.length > MAX_LISTED
    ? `${names.join(", ")} and ${devices.length - MAX_LISTED} more`
    : names.join(", ");
}

/**
 * The sending device: one with Publish on the channel. A named device
 * without Publish is refused; with none named, the only publisher is used,
 * and with several the model must ask the user which one.
 */
async function pickSender(
  call: ToolCall,
  channel: Channel,
  named: string | undefined,
): Promise<Device> {
  const { channel: label, publishers } = await channelConnections(
    call,
    channel,
  );
  if (named) {
    const device = await resolveDevice(call, named);
    if (publishers.some((p) => p.id === device.id)) return device;
    throw new ToolError(
      "NOT_A_PUBLISHER",
      publishers.length === 0
        ? `${device.name} cannot publish on ${label}, and no device can. An Admin or Operator must connect one for publishing.`
        : `${device.name} cannot publish on ${label}. Devices that can: ${listed(publishers)}.`,
    );
  }
  if (publishers.length === 0)
    throw new ToolError(
      "NO_PUBLISHER",
      `No device can publish on ${label}. An Admin or Operator must connect one for publishing.`,
    );
  if (publishers.length > 1)
    throw new ToolError(
      "SENDER_REQUIRED",
      `Several devices can publish on ${label}: ${listed(publishers)}. Ask the user which one sends the command.`,
    );
  return resolveDevice(call, publishers[0].id);
}

export const sendCommand: ToolDefinition<CommandInput> = {
  name: "send_command",
  description:
    "Publishes a SenML command on a channel as a sending device that has Publish on it (to control a device, use a channel that device subscribes to; see list_connections). Changes real equipment. The first call sends nothing: it returns CONFIRMATION_REQUIRED with the device, channel and payload, and the user confirms in the app. After the user has confirmed, call again with the same values and confirm: true. Needs the Operator or Admin role.",
  input: commandInput,
  ability: "manage",
  write: true,
  async prepare(input, call) {
    const channel = await resolveChannel(call, input.channel);
    const device = await pickSender(call, channel, input.device);
    if (JSON.stringify(input.payload).length > MAX_SENML_BYTES)
      throw new ToolError(
        "PAYLOAD_TOO_LARGE",
        `The payload may be at most ${MAX_SENML_BYTES} bytes.`,
      );
    const state: Prepared = { channel, device, records: input.payload };
    return {
      summary: {
        device: { id: device.id, name: device.name },
        channel: { id: channel.id, name: channelLabel(channel) },
        payload: input.payload,
      },
      fingerprint: createHash("sha256")
        .update(
          canonical({
            channelId: channel.id,
            deviceId: device.id,
            payload: input.payload,
          }),
        )
        .digest("hex"),
      state,
      // What Approve sends: the resolved ids, so it uses exactly this sender.
      input: {
        channel: channel.id,
        device: device.id,
        payload: input.payload,
      },
    };
  },
  async handler(_input, call, prepared) {
    const tenantId = requireWorkspace(call);
    if (!prepared)
      throw new ToolError("INTERNAL", "The command was not prepared.");
    const { channel, device, records: given } = prepared.state as Prepared;
    const nowMs = call.deps.now();
    const records: SenmlRecord[] = given.map((r) => ({
      ...r,
      t: r.t ?? nowMs / 1000,
    }));
    try {
      const { topic } = await sendDeviceSenml(
        call.deps.gql,
        tenantId,
        { channelId: channel.id, deviceId: device.id, records },
        { httpUrl: call.deps.httpUrl, fetch: call.deps.fetch, nowMs },
      );
      return {
        sent: true,
        topic,
        channel: { id: channel.id, name: channelLabel(channel) },
        device: { id: device.id, name: device.name },
        records: records.length,
      };
    } catch (error) {
      if (error instanceof SendMessageError)
        throw new ToolError(
          error.status === 404 ? "NOT_FOUND" : "SEND_REFUSED",
          error.message,
        );
      if (error instanceof Error && error.name === "TimeoutError")
        throw new ToolError(
          "UPSTREAM_TIMEOUT",
          "The HTTP adapter did not answer in time.",
        );
      if (error instanceof TypeError)
        throw new ToolError(
          "UPSTREAM_UNREACHABLE",
          "The HTTP adapter is not reachable.",
        );
      throw error;
    }
  },
};

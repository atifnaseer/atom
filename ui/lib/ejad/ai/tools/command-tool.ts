// send_command: publishes SenML on a channel as a device, through the same
// path as the Messages page's "Send message" (sendDeviceSenml). The runner
// checks the role (Operator or Admin), confirm: true, the token scope and
// that the attempt was audited before this handler runs.

import { z } from "zod";
import {
  requireWorkspace,
  resolveChannel,
  resolveDevice,
  workspaceField,
} from "@/lib/ejad/ai/tools/helpers";
import { type ToolDefinition, ToolError } from "@/lib/ejad/ai/tools/types";
import { channelLabel } from "@/lib/ejad/channels";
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
      .describe(
        "Sending device: ID or exact name. It must be connected to the channel for publishing.",
      ),
    payload: z
      .array(senmlRecord)
      .min(1)
      .max(MAX_SENML_RECORDS)
      .describe('SenML records, e.g. [{"n":"valve","vb":true}].'),
    confirm: z
      .boolean()
      .describe(
        "Must be true, and only after the user has explicitly agreed to send this exact command.",
      ),
  })
  .strict();

export type CommandInput = z.infer<typeof commandInput>;

export const sendCommand: ToolDefinition<CommandInput> = {
  name: "send_command",
  description:
    "Publishes a SenML command on a channel as a device. Changes real equipment: first show the user the channel, device and payload and ask them to confirm, then call with confirm: true. Needs the Operator or Admin role.",
  input: commandInput,
  ability: "manage",
  write: true,
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const channel = await resolveChannel(call, input.channel);
    const device = await resolveDevice(call, input.device);
    const nowMs = call.deps.now();
    const records: SenmlRecord[] = input.payload.map((r) => ({
      ...r,
      t: r.t ?? nowMs / 1000,
    }));
    if (JSON.stringify(records).length > MAX_SENML_BYTES)
      throw new ToolError(
        "PAYLOAD_TOO_LARGE",
        `The payload may be at most ${MAX_SENML_BYTES} bytes.`,
      );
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

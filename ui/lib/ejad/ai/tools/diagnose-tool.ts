// diagnose_device (Phase AI-3, C5): why a device is not sending (or
// receiving) data. Read-only, as the user, and only through what the UI
// server can reach: Atom (device, key status, connections, audit log), the
// message reader, and the ejad-store status endpoint. Never the Docker
// socket or container logs, never a device key.
//
// The answer is a checklist: each item ok / problem / unknown, with a
// plain-language cause and, for problems, the fix. Fixes the app can make
// (connect with Publish/Subscribe, turn Store messages on) come back as
// `fixes`; the chat turns them into approval cards for the user. Key
// problems only point to the Credentials tab.

import { z } from "zod";
import {
  requireWorkspace,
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
  type Connection,
  connectionsFromPolicies,
  listChannelPolicies,
  listDevicePolicies,
} from "@/lib/ejad/connections";
import {
  CREDENTIALS_QUERY,
  DEVICES_QUERY,
  type Device,
  isDeviceEnabled,
  newestActiveKey,
} from "@/lib/ejad/devices";
import { messageDate, type ReaderMessage } from "@/lib/ejad/messages";
import { storeState } from "@/lib/ejad/store-messages";

export const DIAGNOSE_TOOL = "diagnose_device";

/** Channels whose history one diagnosis reads. */
const MAX_HISTORY_CHANNELS = 10;
/** Readings per channel used to estimate how often the device reports. */
const HISTORY_SAMPLE = 10;
/** Audit rows scanned for refused attempts. */
const AUDIT_SCAN = 200;
const AUDIT_WINDOW_MS = 24 * 3_600_000;
/** Silent when nothing came for 3 usual gaps, and at least this long. */
const MIN_SILENCE_MS = 5 * 60_000;
/** Fixes proposed from one diagnosis. */
export const MAX_FIXES = 4;

/** "info": worth knowing, but not shown to be this device's problem. */
export type CheckStatus = "ok" | "problem" | "info" | "unknown";

export type CheckId =
  | "device"
  | "device_key"
  | "publish"
  | "subscribe"
  | "store"
  | "last_seen"
  | "refusals"
  | "key_failures"
  | "lockout";

/** A fix the app can make, after the user approves it. */
export type FixAction =
  | {
      tool: "connect_device";
      input: { device: string; channel: string; type: "publish" | "subscribe" };
    }
  | { tool: "set_channel_storage"; input: { channel: string; enabled: true } };

export type DiagnosisCheck = {
  check: CheckId;
  status: CheckStatus;
  /** Stable code; the browser words it (assistant.diagnose.<code>). */
  code: string;
  channel?: { id: string; name: string };
  /** Values for the browser's wording (names, counts, ISO times). */
  vars?: Record<string, string | number>;
  /** Plain English for the model. */
  cause: string;
  fix?: string;
  /** "credentials": the fix is on the device's Credentials tab. */
  link?: "credentials" | "connections";
  action?: FixAction;
};

type Named = { id: string; name: string };

const diagnoseInput = z
  .object({
    workspace_id: workspaceField,
    device: z.string().min(1).describe("Device ID or exact name."),
  })
  .strict();

const AUDIT_QUERY = `
  query EjadDiagnoseAudit($tenantId: ID, $event: String, $from: String, $limit: Int) {
    auditLogs(tenantId: $tenantId, event: $event, outcome: deny, from: $from, limit: $limit) {
      total
      items { details createdAt }
    }
  }
`;

const TENANT_ALIAS_QUERY = `
  query EjadDiagnoseWorkspace($id: ID!) { tenant(id: $id) { id alias } }
`;

type AuditRow = { details: Record<string, unknown> | null; createdAt: string };

/** What can go wrong while reading; such checks become "unknown". */
async function attempt<T>(work: () => Promise<T>): Promise<T | null> {
  try {
    return await work();
  } catch {
    return null;
  }
}

function lastSeenOf(messages: ReaderMessage[]): {
  last: number | null;
  gap: number | null;
} {
  const times = messages
    .map((m) => messageDate(m.time)?.getTime())
    .filter((t): t is number => typeof t === "number")
    .sort((a, b) => b - a);
  if (times.length === 0) return { last: null, gap: null };
  const gaps = times
    .slice(1)
    .map((t, i) => times[i] - t)
    .filter((g) => g > 0)
    .sort((a, b) => a - b);
  return {
    last: times[0],
    gap: gaps.length ? gaps[Math.floor(gaps.length / 2)] : null,
  };
}

function minutesText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 120) return `${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} hours`;
  return `${Math.round(hours / 24)} days`;
}

export const diagnoseDevice: ToolDefinition<z.infer<typeof diagnoseInput>> = {
  name: DIAGNOSE_TOOL,
  description:
    'Troubleshoots one device ("why isn\'t <device> sending data?"): whether it is enabled and has an active key, its Publish/Subscribe connections, whether its channels store messages and ejad-store is storing them, when it last published on each channel, and refused attempts recorded by Atom. Returns a checklist (ok / problem / unknown) with the cause and fix of each problem. Never returns keys.',
  input: diagnoseInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const { gql } = call.deps;
    const now = call.deps.now();
    const device = await resolveDevice(call, input.device);
    const checks: DiagnosisCheck[] = [];
    const deviceRef: Named = { id: device.id, name: device.name };

    // 1. The device itself.
    checks.push(deviceCheck(device));

    // 2. Its keys: only whether one is active, never the key.
    const credentials = await attempt(() =>
      gql<{
        credentials: {
          items: {
            id: string;
            kind: string;
            status: string;
            expiresAt: string | null;
            createdAt: string;
          }[];
        };
      }>({ query: CREDENTIALS_QUERY, variables: { entityId: device.id } }),
    );
    checks.push(keyCheck(credentials?.credentials.items ?? null, now));

    // 3. Channels and connections.
    const channelList = await attempt(() =>
      gql<{ resources: { items: Channel[] } }>({
        query: CHANNELS_QUERY,
        variables: { tenantId, limit: 200, offset: 0 },
      }),
    );
    const channels = new Map(
      (channelList?.resources.items ?? []).map((c) => [c.id, c]),
    );
    const named = (id: string): Named => {
      const channel = channels.get(id);
      return { id, name: channel ? channelLabel(channel) : id };
    };
    const policies = await attempt(() =>
      listDevicePolicies(gql, tenantId, device.id),
    );
    const pairs: Connection[] | null = policies
      ? connectionsFromPolicies(policies).filter((p) =>
          channels.size ? channels.has(p.channelId) : true,
        )
      : null;
    const publishes = new Set(
      (pairs ?? []).filter((p) => p.publish).map((p) => p.channelId),
    );
    const subscribes = new Set(
      (pairs ?? []).filter((p) => p.subscribe).map((p) => p.channelId),
    );

    // 4. History: where it published before, and when last (stored only).
    const stored = [...channels.values()].filter((c) => storeState(c).enabled);
    const historyChannels = [
      ...stored.filter((c) => publishes.has(c.id)),
      ...stored.filter((c) => !publishes.has(c.id)),
    ].slice(0, MAX_HISTORY_CHANNELS);
    const history = new Map<
      string,
      { last: number | null; gap: number | null } | null
    >();
    for (const channel of historyChannels) {
      const page = await attempt(() =>
        call.deps.readMessages({
          workspaceId: tenantId,
          channelId: channel.id,
          params: new URLSearchParams({
            publisher: device.id,
            limit: String(HISTORY_SAMPLE),
          }),
          signal: call.ctx.signal,
        }),
      );
      history.set(channel.id, page ? lastSeenOf(page.messages) : null);
    }
    const publishedBefore = new Set(
      [...history.entries()]
        .filter(([, h]) => h?.last !== null && h?.last !== undefined)
        .map(([id]) => id),
    );

    // 5. Refused attempts Atom recorded for this device (24 h).
    const from = new Date(now - AUDIT_WINDOW_MS).toISOString();
    const authzRows = await attempt(() =>
      gql<{ auditLogs: { items: AuditRow[] } }>({
        query: AUDIT_QUERY,
        variables: { tenantId, event: "authz.check", from, limit: AUDIT_SCAN },
      }),
    );
    const refused = new Map<string, { publish: number; subscribe: number }>();
    for (const row of authzRows?.auditLogs.items ?? []) {
      const d = row.details ?? {};
      if (d.subject_id !== device.id) continue;
      const action = d.action;
      if (action !== "publish" && action !== "subscribe") continue;
      const channelId =
        typeof d.object_id === "string"
          ? d.object_id
          : typeof d.resource_id === "string"
            ? d.resource_id
            : null;
      if (!channelId) continue;
      const entry = refused.get(channelId) ?? { publish: 0, subscribe: 0 };
      entry[action] += 1;
      refused.set(channelId, entry);
    }

    // --- Publish -----------------------------------------------------------
    const shouldPublish = new Set<string>([
      ...publishedBefore,
      ...[...refused.entries()]
        .filter(([, r]) => r.publish > 0)
        .map(([id]) => id),
    ]);
    const fixes: FixAction[] = [];
    if (pairs === null) {
      checks.push({
        check: "publish",
        status: "unknown",
        code: "CONNECTIONS_HIDDEN",
        cause:
          "The device's connections cannot be read with the user's role, so Publish and Subscribe were not checked.",
      });
    } else {
      for (const id of shouldPublish) {
        if (publishes.has(id)) continue;
        const channel = named(id);
        const action: FixAction = {
          tool: "connect_device",
          input: { device: device.id, channel: id, type: "publish" },
        };
        fixes.push(action);
        checks.push({
          check: "publish",
          status: "problem",
          code: "PUBLISH_MISSING",
          channel,
          vars: { device: device.name, channel: channel.name },
          cause: `${device.name} sent data to ${channel.name} before${refused.get(id)?.publish ? " and Atom refused its recent attempts" : ""}, but it is no longer connected with Publish there, so its messages are refused.`,
          fix: `Connect ${device.name} to ${channel.name} with Publish.`,
          link: "connections",
          action,
        });
      }
      for (const id of publishes) {
        const channel = named(id);
        checks.push({
          check: "publish",
          status: "ok",
          code: "PUBLISH_OK",
          channel,
          vars: { channel: channel.name },
          cause: `${device.name} may publish on ${channel.name}.`,
        });
      }
      if (publishes.size === 0 && shouldPublish.size === 0)
        checks.push({
          check: "publish",
          status: "problem",
          code: "NO_PUBLISH",
          vars: { device: device.name },
          cause: `${device.name} is not connected with Publish to any channel, so it cannot send data anywhere.`,
          fix: "Connect it with Publish to the channel it should send to (device page → Connections tab).",
          link: "connections",
        });
    }

    // --- Subscribe -----------------------------------------------------------
    if (pairs !== null) {
      const names = await deviceNames(call);
      for (const id of subscribes) {
        const channel = named(id);
        const policiesOnChannel = await attempt(() =>
          listChannelPolicies(gql, tenantId, id),
        );
        const senders = policiesOnChannel
          ? connectionsFromPolicies(policiesOnChannel)
              .filter(
                (p) =>
                  p.channelId === id && p.publish && p.deviceId !== device.id,
              )
              .map((p) => names.get(p.deviceId) ?? p.deviceId)
          : null;
        if (senders && senders.length === 0)
          checks.push({
            check: "subscribe",
            status: "problem",
            code: "SUBSCRIBE_NO_SENDER",
            channel,
            vars: { channel: channel.name },
            cause: `${device.name} subscribes on ${channel.name}, but no other device may publish there, so nothing can send it commands.`,
            fix: `Connect the controlling device (for example a control app) to ${channel.name} with Publish.`,
            link: "connections",
          });
        else
          checks.push({
            check: "subscribe",
            status: "ok",
            code: senders ? "SUBSCRIBE_OK" : "SUBSCRIBE_OK_UNKNOWN_SENDERS",
            channel,
            vars: {
              channel: channel.name,
              senders: (senders ?? []).slice(0, 5).join(", "),
            },
            cause: senders
              ? `${device.name} subscribes on ${channel.name} (it receives commands there); it is controlled by ${senders.slice(0, 5).join(", ")}, which may publish on that channel.`
              : `${device.name} subscribes on ${channel.name} (it receives commands there).`,
          });
      }
      for (const [id, r] of refused) {
        if (r.subscribe === 0 || subscribes.has(id)) continue;
        const channel = named(id);
        const action: FixAction = {
          tool: "connect_device",
          input: { device: device.id, channel: id, type: "subscribe" },
        };
        fixes.push(action);
        checks.push({
          check: "subscribe",
          status: "problem",
          code: "SUBSCRIBE_MISSING",
          channel,
          vars: {
            device: device.name,
            channel: channel.name,
            count: r.subscribe,
          },
          cause: `Atom refused ${r.subscribe} attempt(s) by ${device.name} to subscribe on ${channel.name} in the last 24 hours: it has no Subscribe connection there.`,
          fix: `Connect ${device.name} to ${channel.name} with Subscribe.`,
          link: "connections",
          action,
        });
      }
      if (
        subscribes.size === 0 &&
        ![...refused.values()].some((r) => r.subscribe)
      )
        checks.push({
          check: "subscribe",
          status: "ok",
          code: "SUBSCRIBE_NONE",
          cause: `${device.name} does not subscribe on any channel, so it receives no commands (normal for a sensor).`,
        });
    }

    // --- Storage and last publish, per channel it sends to -----------------
    const sendChannels = [...new Set([...publishes, ...shouldPublish])];
    const storing = await attempt(() =>
      call.deps.storeStatus ? call.deps.storeStatus() : Promise.resolve(null),
    );
    for (const id of sendChannels) {
      const channel = channels.get(id);
      const ref = named(id);
      if (!channel) continue;
      if (!storeState(channel).enabled) {
        const action: FixAction = {
          tool: "set_channel_storage",
          input: { channel: id, enabled: true },
        };
        fixes.push(action);
        checks.push({
          check: "store",
          status: "problem",
          code: "STORE_OFF",
          channel: ref,
          vars: { channel: ref.name },
          cause: `Store messages is off on ${ref.name}: messages pass through live but are not saved, so there is no history, no charts and no "last seen".`,
          fix: `Turn Store messages on for ${ref.name}.`,
          action,
        });
      } else if (!storing) {
        checks.push({
          check: "store",
          status: "unknown",
          code: "STORE_SERVICE_UNKNOWN",
          channel: ref,
          vars: { channel: ref.name },
          cause: `Store messages is on for ${ref.name}, but the ejad-store service did not answer, so whether it is storing cannot be checked.`,
        });
      } else if (!storing.includes(id)) {
        checks.push({
          check: "store",
          status: "problem",
          code: "STORE_NOT_ACTIVE",
          channel: ref,
          vars: { channel: ref.name },
          cause: `Store messages is on for ${ref.name}, but ejad-store is not storing it yet. It picks up newly switched channels within about a minute.`,
          fix: "Wait a minute and diagnose again; if it stays like this, the ejad-store service needs attention from an administrator.",
        });
      } else {
        checks.push({
          check: "store",
          status: "ok",
          code: "STORE_OK",
          channel: ref,
          vars: { channel: ref.name },
          cause: `${ref.name} stores messages, and ejad-store is storing it.`,
        });
      }

      if (!storeState(channel).enabled) {
        checks.push({
          check: "last_seen",
          status: "unknown",
          code: "LAST_SEEN_NOT_STORED",
          channel: ref,
          vars: { channel: ref.name },
          cause: `${ref.name} does not store messages, so when the device last published there is unknown.`,
        });
        continue;
      }
      if (!history.has(id)) continue;
      const seen = history.get(id);
      if (!seen) {
        checks.push({
          check: "last_seen",
          status: "unknown",
          code: "LAST_SEEN_UNREADABLE",
          channel: ref,
          vars: { channel: ref.name },
          cause: `The stored messages of ${ref.name} could not be read.`,
        });
      } else if (seen.last === null) {
        checks.push({
          check: "last_seen",
          status: "problem",
          code: "NEVER_SEEN",
          channel: ref,
          vars: { channel: ref.name },
          cause: `There are no stored messages from ${device.name} on ${ref.name}: it has never sent data there since storing was turned on.`,
          fix: "Check that the device is powered, online and configured with this channel's topic and its current key.",
          link: "credentials",
        });
      } else {
        const age = now - seen.last;
        const silentAfter = Math.max(MIN_SILENCE_MS, 3 * (seen.gap ?? 0));
        const time = new Date(seen.last).toISOString();
        // A device that subscribes (a plug, a valve) usually reports only
        // when it gets a command: a quiet spell is not a fault by itself.
        const onCommand = subscribes.size > 0;
        checks.push(
          age > silentAfter && onCommand
            ? {
                check: "last_seen",
                status: "ok",
                code: "QUIET_ON_COMMAND",
                channel: ref,
                vars: { channel: ref.name, time },
                cause: `${device.name} last reported on ${ref.name} at ${time} (${minutesText(age)} ago). It subscribes for commands and reports when it gets one, so quiet periods are normal.`,
              }
            : age > silentAfter
              ? {
                  check: "last_seen",
                  status: "problem",
                  code: "SILENT",
                  channel: ref,
                  vars: { channel: ref.name, time },
                  cause: `${device.name} last published on ${ref.name} at ${time} (${minutesText(age)} ago)${seen.gap ? `; it usually reports every ${minutesText(seen.gap)}` : ""}.`,
                  fix: "If the checks above are fine, check the device itself: power, network, and that it uses its current key.",
                }
              : {
                  check: "last_seen",
                  status: "ok",
                  code: "RECENT",
                  channel: ref,
                  vars: { channel: ref.name, time },
                  cause: `${device.name} last published on ${ref.name} at ${time} (${minutesText(age)} ago).`,
                },
        );
      }
    }
    if (pairs !== null && sendChannels.length === 0 && stored.length > 0) {
      const anyHistory = [...history.values()].some((h) => h?.last);
      if (!anyHistory)
        checks.push({
          check: "last_seen",
          status: "problem",
          code: "NO_MESSAGES",
          vars: { device: device.name },
          cause: `There are no stored messages from ${device.name} on any channel that stores messages.`,
          fix: "Connect it with Publish first; then check that the device is online and uses its current key.",
          link: "connections",
        });
    }

    // --- Refused attempts and key failures --------------------------------------
    if (authzRows === null)
      checks.push({
        check: "refusals",
        status: "unknown",
        code: "AUDIT_HIDDEN",
        cause:
          "The audit log cannot be read with the user's role, so refused publish/subscribe attempts were not checked.",
      });
    else {
      const total = [...refused.values()].reduce(
        (sum, r) => sum + r.publish + r.subscribe,
        0,
      );
      checks.push(
        total > 0
          ? {
              check: "refusals",
              status: "problem",
              code: "REFUSED",
              vars: {
                count: total,
                channels: [...refused.keys()]
                  .map((id) => named(id).name)
                  .join(", "),
              },
              cause: `Atom refused ${total} publish/subscribe attempt(s) by ${device.name} in the last 24 hours (on ${[...refused.keys()].map((id) => named(id).name).join(", ")}).`,
              fix: "Add the missing connection (see the connection items).",
              link: "connections",
            }
          : {
              check: "refusals",
              status: "ok",
              code: "NO_REFUSALS",
              cause: `Atom recorded no refused publish/subscribe attempts by ${device.name} in the last 24 hours.`,
            },
      );
    }
    checks.push(await keyFailuresCheck(call, tenantId, device, from));
    checks.push({
      check: "lockout",
      status: "unknown",
      code: "LOCKOUT_UNKNOWN",
      // No `fix`: nothing was found, and a fix line made the model claim a
      // lockout. The browser words the 429 advice (diagnose.code.*).
      cause:
        'Not checked, and not a finding: whether the device is locked out cannot be read here. Do not say it is locked out. Only if the device itself reports HTTP 429 ("too many failed login attempts") must it wait a few minutes before retrying with the right key.',
    });

    for (const c of checks) if (c.channel) call.targets.add(c.channel.id);
    const canFix = call.access?.can.manage === true;
    const problems = checks.filter((c) => c.status === "problem").length;
    // A plain JSON copy: the result sanitizer drops any object it meets a
    // second time (shared channel refs and fix actions).
    return jsonCopy({
      device: { ...deviceRef, status: device.status },
      checkedAt: new Date(now).toISOString(),
      summary: {
        ok: checks.filter((c) => c.status === "ok").length,
        problems,
        unknown: checks.filter((c) => c.status === "unknown").length,
      },
      checks,
      fixes: canFix ? fixes.slice(0, MAX_FIXES) : [],
      canFix,
      note: canFix
        ? "Fixes are only proposed: the app shows the user an approval card for each fix in `fixes`. Nothing changes until the user approves."
        : "The user's role cannot change connections or storage; an Operator or Admin must apply the fixes.",
    });
  },
};

function deviceCheck(device: Device): DiagnosisCheck {
  if (isDeviceEnabled(device))
    return {
      check: "device",
      status: "ok",
      code: "DEVICE_ENABLED",
      vars: { device: device.name },
      cause: `${device.name} exists in this workspace and is enabled.`,
    };
  return {
    check: "device",
    status: "problem",
    code: "DEVICE_DISABLED",
    vars: { device: device.name, status: device.status },
    cause: `${device.name} is ${device.status === "inactive" ? "disabled" : device.status}: Atom refuses everything it sends.`,
    fix: "Enable the device on its page (Enable button), if it should be working.",
  };
}

function keyCheck(
  items:
    | {
        kind: string;
        status: string;
        expiresAt: string | null;
        createdAt: string;
        id: string;
      }[]
    | null,
  now: number,
): DiagnosisCheck {
  if (items === null)
    return {
      check: "device_key",
      status: "unknown",
      code: "KEY_HIDDEN",
      cause:
        "The device's keys cannot be checked with the user's role (only whether one is active is ever checked, never the key itself).",
    };
  const shared = items.filter((c) => c.kind === "shared_key");
  if (newestActiveKey(shared as never, now))
    return {
      check: "device_key",
      status: "ok",
      code: "KEY_ACTIVE",
      cause: "The device has an active key.",
    };
  const expired = shared.some(
    (c) =>
      c.status === "active" && c.expiresAt && Date.parse(c.expiresAt) <= now,
  );
  return {
    check: "device_key",
    status: "problem",
    code: expired ? "KEY_EXPIRED" : "NO_ACTIVE_KEY",
    cause: expired
      ? "The device's key has expired, so it cannot authenticate."
      : "The device has no active key, so it cannot authenticate.",
    fix: "Open the device's Credentials tab and rotate (create) a key, then configure the device with it.",
    link: "credentials",
  };
}

/**
 * Wrong-key logins. Atom records them as `auth.login` denies with no tenant,
 * so only platform admins can read them. Rows whose identifier is this
 * device's id are this device's; rows with the workspace alias (key-only
 * logins) are workspace-wide and may come from any device, so they are only
 * "info", never this device's problem.
 */
async function keyFailuresCheck(
  call: ToolCall,
  tenantId: string,
  device: { id: string; name: string },
  from: string,
): Promise<DiagnosisCheck> {
  if (!call.access?.platformAdmin)
    return {
      check: "key_failures",
      status: "unknown",
      code: "KEY_FAILURES_HIDDEN",
      cause:
        "Failed logins with a wrong key are recorded without a workspace, so only platform admins can see them; they were not checked.",
    };
  const [tenant, rows] = await Promise.all([
    attempt(() =>
      call.deps.gql<{ tenant: { alias: string | null } | null }>({
        query: TENANT_ALIAS_QUERY,
        variables: { id: tenantId },
      }),
    ),
    attempt(() =>
      call.deps.gql<{ auditLogs: { items: AuditRow[] } }>({
        query: AUDIT_QUERY,
        variables: { event: "auth.login", from, limit: AUDIT_SCAN },
      }),
    ),
  ]);
  const alias = tenant?.tenant?.alias;
  if (!rows || !alias)
    return {
      check: "key_failures",
      status: "unknown",
      code: "KEY_FAILURES_UNREADABLE",
      cause:
        "The audit log could not be read, so failed key logins were not checked.",
    };
  const ids = rows.auditLogs.items.map((r) => r.details?.identifier);
  const own = ids.filter((id) => id === device.id).length;
  if (own > 0)
    return {
      check: "key_failures",
      status: "problem",
      code: "KEY_FAILURES",
      vars: { count: own },
      cause: `Atom refused ${own} login(s) by ${device.name} with a wrong key in the last 24 hours; it may still use an old key.`,
      fix: "Check the key the device uses: Credentials tab → Reveal (or Rotate and update the device).",
      link: "credentials",
    };
  const shared = ids.filter((id) => id === alias).length;
  return shared > 0
    ? {
        check: "key_failures",
        status: "info",
        code: "KEY_FAILURES_WORKSPACE",
        vars: { count: shared },
        cause: `Atom refused ${shared} key-only login(s) with a wrong key to this workspace in the last 24 hours. They are workspace-wide and may not come from this device; Atom cannot tell which device sent them.`,
      }
    : {
        check: "key_failures",
        status: "ok",
        code: "NO_KEY_FAILURES",
        cause: `Atom recorded no logins with a wrong key by ${device.name} or to this workspace in the last 24 hours.`,
      };
}

async function deviceNames(call: ToolCall): Promise<Map<string, string>> {
  const result = await attempt(() =>
    call.deps.gql<{ entities: { items: Device[] } }>({
      query: DEVICES_QUERY,
      variables: { tenantId: requireWorkspace(call), limit: 200, offset: 0 },
    }),
  );
  return new Map((result?.entities.items ?? []).map((d) => [d.id, d.name]));
}

function jsonCopy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

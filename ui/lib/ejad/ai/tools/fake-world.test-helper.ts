// Test double for the AI tools: a small Atom + reader + HTTP adapter in
// memory, answering by GraphQL operation name, as a user with a given role.
// Every object carries secret-looking data so tests can prove none leaks.

import { vi } from "vitest";
import { checkAlias, WORKSPACE_CHECK_ACTIONS } from "@/lib/ejad/access";
import type { AuditRecord } from "@/lib/ejad/ai/tools/audit";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import { createConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
import { createDraftStore } from "@/lib/ejad/ai/tools/drafts";
import type {
  TokenScope,
  ToolContext,
  ToolDeps,
} from "@/lib/ejad/ai/tools/types";
import type { ReaderMessage } from "@/lib/ejad/messages";

export const WS = "dcb2b6e0-ec6a-4d46-b384-363918e729d4";
export const OTHER_WS = "0b1c2d3e-4f50-4617-8899-aabbccddeeff";
export const USER = "11111111-2222-4333-8444-555555555555";
export const DEV1 = "63250f6a-31e7-46ed-bf2d-1ccebb863429";
export const DEV2 = "7a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
export const DEV3 = "8b2c3d4e-5f6a-4b7c-9d8e-0f1a2b3c4d5e";
export const CH1 = "f31ba3d3-52f5-40dd-8d72-ad8587564217";
export const CH2 = "a42cb4e4-63a6-41ee-9e83-be9698675328";
export const GROUP = "c0ffee00-1234-4abc-8def-001122334455";
export const CHILD_GROUP = "c0ffee00-1234-4abc-8def-001122334466";
export const NOW = Date.parse("2026-12-12T12:00:00Z");

/** Secrets planted in the world; none may appear in any tool output. */
export const USER_TOKEN =
  "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlLXZhbHVl";
export const DEVICE_KEY = "dk_live_9f8e7d6c5b4a3f2e1d0c";
export const METADATA_PASSWORD = "hunter2-wifi-pass";
export const ATOM_TOKEN = "atom_pat_0123456789abcdefghij";
export const PLANTED_SECRETS = [
  USER_TOKEN,
  DEVICE_KEY,
  METADATA_PASSWORD,
  ATOM_TOKEN,
];

export type Role = "admin" | "operator" | "viewer" | "none";

const ROLE_ACTIONS: Record<Role, string[]> = {
  admin: ["read", "manage", "role.manage", "policy.manage"],
  operator: ["read", "manage"],
  viewer: ["read"],
  none: [],
};

function device(id: string, name: string, status = "active", extra = {}) {
  return {
    id,
    name,
    externalId: `SN-${name}`,
    tenantId: WS,
    kind: "device",
    status,
    attributes: {
      source: "magistrala",
      tags: ["floor-1"],
      metadata: {
        location: "Room 101",
        wifi_password: METADATA_PASSWORD,
        notes: `provisioned with token ${ATOM_TOKEN}`,
      },
      secret: DEVICE_KEY,
    },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: null,
    managedBy: null,
    // DEV1 is in "Cold rooms" and its child "Freezer"; DEV2 only in "Freezer".
    objectGroupIds:
      id === DEV1 ? [GROUP, CHILD_GROUP] : id === DEV2 ? [CHILD_GROUP] : [],
    ...extra,
  };
}

function channel(id: string, name: string, route: string, store: boolean) {
  return {
    id,
    kind: "channel",
    name,
    tenantId: WS,
    attributes: { route, ...(store ? { store_messages: true } : {}) },
    createdAt: "2026-12-01T00:00:00Z",
    updatedAt: null,
    managedBy: null,
    objectGroupIds: [],
  };
}

export type World = ReturnType<typeof createWorld>;

export function createWorld(
  options: {
    role?: Role;
    tokenScope?: TokenScope;
    maxRows?: number;
    devices?: number;
    messages?: ReaderMessage[];
    atomAuditFails?: boolean;
    logFails?: boolean;
    /** Atom audit rows (authz.check / auth.login denies) for diagnose. */
    auditRows?: { event: string; details: Record<string, unknown> }[];
    /** Channel ids ejad-store reports; null = it does not answer. */
    storing?: string[] | null;
    /** The user holds platform-wide manage (platform admin). */
    platformAdmin?: boolean;
    /** Channel connections; default: DEV1 publishes on CH2, DEV2 subscribes. */
    connections?: {
      deviceId: string;
      channelId: string;
      actions: ("publish" | "subscribe")[];
    }[];
  } = {},
) {
  const role = options.role ?? "viewer";
  const devices = [
    device(DEV1, "cold-room-1"),
    device(DEV2, "cold-room-2"),
    device(DEV3, "old-meter", "inactive"),
  ];
  for (let i = 3; i < (options.devices ?? 3); i++)
    devices.push(
      device(
        `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
        `bulk-${i}`,
      ),
    );
  const channels = [
    channel(CH1, "Cold room", "cold-room", true),
    channel(CH2, "Commands", "commands", false),
  ];
  const messages: ReaderMessage[] = options.messages ?? [
    {
      name: "temperature",
      unit: "Cel",
      value: 4.2,
      publisher: DEV1,
      time: (NOW - 60_000) * 1e6,
    },
    {
      name: "temperature",
      unit: "Cel",
      value: 3.8,
      publisher: DEV1,
      time: (NOW - 120_000) * 1e6,
    },
    {
      name: "humidity",
      unit: "%RH",
      value: 61,
      publisher: DEV1,
      time: (NOW - 90_000) * 1e6,
    },
    {
      name: "status",
      string_value: `ok token=${DEVICE_KEY}`,
      publisher: DEV1,
      time: (NOW - 30_000) * 1e6,
    },
  ];
  const connections =
    options.connections ??
    [
      { deviceId: DEV1, channelId: CH2, actions: ["publish"] as const },
      { deviceId: DEV2, channelId: CH2, actions: ["subscribe"] as const },
    ].map((c) => ({ ...c, actions: [...c.actions] }));
  const audits: AuditRecord[] = [];
  const atomAudits: Record<string, unknown>[] = [];
  const logLines: string[] = [];
  const queries: string[] = [];
  const posts: { url: string; init: RequestInit }[] = [];

  const gql = vi.fn(
    async ({
      query,
      variables = {},
    }: {
      query: string;
      variables?: Record<string, unknown>;
    }) => {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? "";
      queries.push(op);
      const v = variables as Record<string, never>;
      switch (op) {
        case "EjadAccess": {
          const allowed = new Set(ROLE_ACTIONS[role]);
          const out: Record<string, { allowed: boolean }> = {
            platform: { allowed: options.platformAdmin === true },
          };
          const inWorkspace = v.workspaceId === WS;
          for (const action of WORKSPACE_CHECK_ACTIONS)
            out[checkAlias(action)] = {
              allowed: inWorkspace && allowed.has(action),
            };
          return out;
        }
        case "EjadWorkspaces":
          return {
            tenants: {
              total: 1,
              items: [
                {
                  id: WS,
                  name: "Demo",
                  alias: "ejad-demo",
                  status: "active",
                  tags: [],
                  attributes: { metadata: { api_key: ATOM_TOKEN } },
                  createdAt: "2026-12-01T00:00:00Z",
                },
              ],
            },
          };
        case "EjadWorkspaceRoles": {
          const out: Record<string, { allowed: boolean }> = {};
          for (const action of ROLE_ACTIONS[role])
            out[`w0_${checkAlias(action)}`] = { allowed: true };
          return out;
        }
        case "EjadDevices": {
          let items = devices.filter((d) => d.tenantId === v.tenantId);
          if (v.status) items = items.filter((d) => d.status === v.status);
          if (v.parentGroupId)
            items = items.filter((d) =>
              d.objectGroupIds.includes(v.parentGroupId),
            );
          if (v.q)
            items = items.filter((d) =>
              d.name.includes(String(v.q).toLowerCase()),
            );
          const offset = Number(v.offset ?? 0);
          const limit = Math.min(Number(v.limit ?? 20), 100);
          return {
            entities: {
              total: items.length,
              items: items.slice(offset, offset + limit),
            },
          };
        }
        case "EjadDeviceByExternalId":
          return {
            entities: {
              items: devices.filter((d) => d.externalId === v.externalId),
            },
          };
        case "EjadDevice":
          return { entity: devices.find((d) => d.id === v.id) ?? null };
        case "EjadChannels": {
          const items = channels.filter(
            (c) => !v.q || c.name.toLowerCase().includes(String(v.q)),
          );
          return {
            resources: {
              total: items.length,
              items: items.slice(0, Number(v.limit ?? 20)),
            },
          };
        }
        case "EjadChannel":
          return { resource: channels.find((c) => c.id === v.id) ?? null };
        case "EjadChannelsByRoute":
          return {
            resources: {
              items: channels.filter(
                (c) =>
                  c.attributes.route ===
                  (v.attributes as unknown as { route: string }).route,
              ),
            },
          };
        case "EjadChannelsSearch":
          return { resources: { items: channels } };
        case "EjadObjectGroups": {
          const group = (
            id: string,
            name: string,
            parentId: string | null,
          ) => ({
            id,
            name,
            description: null,
            tenantId: WS,
            parentId,
            status: "active",
            attributes: null,
            createdAt: "2026-12-01T00:00:00Z",
            updatedAt: null,
            managedBy: null,
          });
          return {
            objectGroups: {
              total: 2,
              items: [
                group(GROUP, "Cold rooms", null),
                group(CHILD_GROUP, "Freezer", GROUP),
              ],
            },
          };
        }
        case "EjadDashboards":
          return {
            resources: {
              total: 1,
              items: [
                {
                  id: "d1",
                  kind: "ejad_dashboard",
                  name: "Cold chain",
                  tenantId: WS,
                  attributes: { layout: [] },
                  createdAt: "2026-12-01T00:00:00Z",
                  updatedAt: null,
                },
              ],
            },
          };
        case "EjadChannelPolicies": {
          const items = connections
            .filter((c) => c.channelId === v.objectId)
            .map((c, index) => ({
              id: `cp${index}`,
              tenantId: WS,
              subjectKind: "entity",
              subjectId: c.deviceId,
              permissionBlockId: `cb${index}`,
              permissionBlock: {
                id: `cb${index}`,
                tenantId: WS,
                scopeMode: "object",
                objectKind: "resource",
                objectType: "resource:channel",
                objectId: c.channelId,
                groupId: null,
                effect: "allow",
                actions: c.actions.map((name) => ({ id: name, name })),
              },
            }));
          return { directPolicies: { total: items.length, items } };
        }
        case "EjadSubjectPolicies": {
          if (role === "viewer") throw new Error("forbidden");
          const items = connections
            .filter((c) => c.deviceId === v.subjectId)
            .map((c, index) => ({
              id: `p${index}`,
              tenantId: WS,
              subjectKind: "entity",
              subjectId: c.deviceId,
              permissionBlockId: `b${index}`,
              permissionBlock: {
                id: `b${index}`,
                tenantId: WS,
                scopeMode: "object",
                objectKind: "resource",
                objectType: "resource:channel",
                objectId: c.channelId,
                groupId: null,
                effect: "allow",
                actions: c.actions.map((name) => ({ id: name, name })),
              },
            }));
          return { directPolicies: { total: items.length, items } };
        }
        case "EjadSendTargets":
          return {
            tenant: { id: WS, alias: "ejad-demo" },
            device: devices.find((d) => d.id === v.deviceId) ?? null,
            channel: channels.find((c) => c.id === v.channelId) ?? null,
            credentials: {
              items: [
                {
                  id: "cred-1",
                  kind: "shared_key",
                  status: "active",
                  expiresAt: null,
                  createdAt: "2026-12-01T00:00:00Z",
                },
              ],
            },
          };
        case "EjadRevealSharedKey":
          return {
            revealSharedKey: {
              credentialId: "cred-1",
              key: DEVICE_KEY,
              expiresAt: null,
            },
          };
        case "EjadDeviceCredentials":
          return {
            credentials: {
              total: 1,
              items: [
                {
                  id: "cred-1",
                  kind: "shared_key",
                  identifier: DEVICE_KEY,
                  status: "active",
                  expiresAt: null,
                  createdAt: "2026-12-01T00:00:00Z",
                  managedBy: null,
                },
              ],
            },
          };
        case "EjadDiagnoseAudit": {
          if (role === "viewer" || role === "none")
            throw new Error("forbidden");
          const items = (options.auditRows ?? [])
            .filter((r) => r.event === v.event)
            .map((r) => ({
              details: r.details,
              createdAt: "2026-12-12T11:00:00Z",
            }));
          return { auditLogs: { total: items.length, items } };
        }
        case "EjadDiagnoseWorkspace":
          return { tenant: { id: WS, alias: "ejad-demo" } };
        case "EjadRecordAiToolCall":
          if (options.atomAuditFails) throw new TypeError("fetch failed");
          atomAudits.push(v.input as unknown as Record<string, unknown>);
          return { recordAiToolCall: true };
        default:
          throw new Error(`unexpected operation ${op}`);
      }
    },
  );

  const readMessages = vi.fn(
    async ({ params }: { channelId: string; params: URLSearchParams }) => {
      let rows = [...messages];
      const name = params.get("name");
      const publisher = params.get("publisher");
      const from = params.get("from");
      if (name) rows = rows.filter((m) => m.name === name);
      if (publisher) rows = rows.filter((m) => m.publisher === publisher);
      if (from) rows = rows.filter((m) => (m.time ?? 0) >= Number(from));
      rows.sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
      const limit = Number(params.get("limit") ?? 10);
      return {
        total: rows.length,
        offset: 0,
        limit,
        messages: rows.slice(0, limit),
      };
    },
  );

  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    posts.push({ url, init });
    return new Response(null, { status: 202 });
  });

  const sink = createAuditSink(gql as never, (line) => {
    if (options.logFails) throw new Error("log unavailable");
    logLines.push(line);
  });

  const deps: ToolDeps = {
    gql: gql as never,
    readMessages: readMessages as never,
    audit: async (record) => {
      audits.push(record);
      return sink(record);
    },
    now: () => NOW,
    maxRows: options.maxRows ?? 200,
    httpUrl: "http://adapter.test/http",
    fetch: fetch as never,
    confirmations: createConfirmationStore(),
    drafts: createDraftStore(),
    storeStatus: async () =>
      options.storing === undefined ? [CH1] : options.storing,
  };
  const ctx: ToolContext = {
    token: USER_TOKEN,
    entityId: USER,
    workspaceId: WS,
    tokenScope: options.tokenScope ?? "read",
  };
  return {
    ctx,
    deps,
    gql,
    readMessages,
    fetch,
    audits,
    atomAudits,
    logLines,
    queries,
    posts,
  };
}

/** Fails the test if any planted secret appears anywhere in `value`. */
export function leakedSecrets(value: unknown): string[] {
  const text = JSON.stringify(value);
  return PLANTED_SECRETS.filter((secret) => text.includes(secret));
}

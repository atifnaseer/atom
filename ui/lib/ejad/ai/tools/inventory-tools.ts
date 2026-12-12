// AI tools that read the workspace inventory: workspaces, devices,
// channels, groups and dashboards. Each one goes through the same Atom
// queries the Ejad pages use, with the user's own token.

import { z } from "zod";
import {
  type AccessCheckResult,
  MAX_ROLE_CHECKS,
  rolesFromCheck,
  workspaceRolesMutation,
  workspaceRolesVariables,
} from "@/lib/ejad/access";
import {
  channelRow,
  deviceRow,
  devicesInGroups,
  includeChildGroupsField,
  requireWorkspace,
  resolveDevice,
  resolveGroupSubtree,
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
  listDevicePolicies,
} from "@/lib/ejad/connections";
import {
  DASHBOARDS_QUERY,
  type Dashboard,
  dashboardName,
  parseLayout,
} from "@/lib/ejad/dashboards";
import {
  DEVICE_BY_EXTERNAL_ID_QUERY,
  DEVICES_QUERY,
  type Device,
  deviceMetadata,
} from "@/lib/ejad/devices";
import { fetchAllObjectGroups } from "@/lib/ejad/groups";
import { WORKSPACES_QUERY, type Workspace } from "@/lib/ejad/workspaces";

const limitField = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe("Most rows to return (capped by the server).");

function capped(limit: number | undefined, maxRows: number) {
  return Math.min(limit ?? maxRows, maxRows);
}

// --- list_workspaces ---------------------------------------------------------

const listWorkspacesInput = z.object({ limit: limitField }).strict();

export const listWorkspaces: ToolDefinition<
  z.infer<typeof listWorkspacesInput>
> = {
  name: "list_workspaces",
  description:
    "Lists the workspaces the user can see, with the user's role in each (admin, operator, viewer) and which one is selected.",
  input: listWorkspacesInput,
  ability: null,
  async handler(input, { ctx, deps }) {
    const limit = capped(input.limit, deps.maxRows);
    const { tenants } = await deps.gql<{
      tenants: { total: number; items: Workspace[] };
    }>({ query: WORKSPACES_QUERY, variables: { limit, offset: 0 } });
    const items = tenants.items.slice(0, limit);
    const ids = items.slice(0, MAX_ROLE_CHECKS).map((w) => w.id);
    let roles: Record<string, string | null> = {};
    if (ids.length > 0) {
      const result = await deps.gql<AccessCheckResult>({
        query: workspaceRolesMutation(ids),
        variables: workspaceRolesVariables(ctx.entityId, ids),
      });
      roles = rolesFromCheck(ids, result);
    }
    return {
      total: tenants.total,
      truncated: tenants.total > items.length,
      workspaces: items.map((w) => ({
        id: w.id,
        name: w.name,
        route: w.alias,
        status: w.status,
        role: roles[w.id] ?? null,
        selected: w.id === ctx.workspaceId,
      })),
    };
  },
};

// --- list_devices --------------------------------------------------------------

const listDevicesInput = z
  .object({
    workspace_id: workspaceField,
    group: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only devices in this group (group ID or exact name); see include_child_groups.",
      ),
    include_child_groups: includeChildGroupsField,
    status: z
      .enum(["active", "inactive", "suspended"])
      .optional()
      .describe("active = enabled, inactive = disabled."),
    search: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Text in the name or tags, or an exact external ID."),
    limit: limitField,
  })
  .strict();

type DevicesPage = { entities: { total: number; items: Device[] } };

const DEVICE_STATUSES = ["active", "inactive", "suspended"] as const;

/** list_devices for a group: the group and every group below it. */
async function listDevicesInGroup(
  call: ToolCall,
  input: {
    group?: string;
    include_child_groups?: boolean;
    status?: string;
    search?: string;
  },
  limit: number,
) {
  const subtree = await resolveGroupSubtree(
    call,
    input.group as string,
    input.include_child_groups ?? true,
  );
  const { devices, complete } = await devicesInGroups(call, subtree.groupIds, {
    status: input.status,
    q: input.search,
    externalId: input.search,
  });
  const items = devices.slice(0, limit);
  const truncated = devices.length > items.length;
  const statusCounts =
    truncated && !input.status
      ? Object.fromEntries(
          DEVICE_STATUSES.map((status) => [
            status,
            devices.filter((d) => d.status === status).length,
          ]),
        )
      : undefined;
  return {
    total: devices.length,
    truncated,
    ...(statusCounts ? { statusCounts } : {}),
    groupsSearched: subtree.groupIds.length,
    ...(complete && subtree.complete
      ? {}
      : { complete: false, note: "The group is too large to list fully." }),
    devices: items.map(deviceRow),
  };
}

export const listDevices: ToolDefinition<z.infer<typeof listDevicesInput>> = {
  name: "list_devices",
  description:
    "Lists devices in the workspace, newest first, optionally filtered by group, status or search text. Returns counts per status when the list is cut short.",
  input: listDevicesInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const { gql, maxRows } = call.deps;
    const limit = capped(input.limit, maxRows);
    if (input.group) return listDevicesInGroup(call, input, limit);
    const filters = { tenantId, status: input.status };
    const page = await gql<DevicesPage>({
      query: DEVICES_QUERY,
      variables: { ...filters, q: input.search, limit, offset: 0 },
    });
    let items = page.entities.items;
    let total = page.entities.total;
    if (input.search) {
      const exact = await gql<{ entities: { items: Device[] } }>({
        query: DEVICE_BY_EXTERNAL_ID_QUERY,
        variables: { ...filters, externalId: input.search },
      });
      const extra = exact.entities.items.filter(
        (d) => !items.some((i) => i.id === d.id),
      );
      items = [...extra, ...items];
      total += extra.length;
    }
    items = items.slice(0, limit);
    const truncated = total > items.length;
    let statusCounts: Record<string, number> | undefined;
    if (truncated && !input.status) {
      statusCounts = {};
      for (const status of DEVICE_STATUSES) {
        const counted = await gql<DevicesPage>({
          query: DEVICES_QUERY,
          variables: { ...filters, q: input.search, status, limit: 1 },
        });
        statusCounts[status] = counted.entities.total;
      }
    }
    return {
      total,
      truncated,
      ...(statusCounts ? { statusCounts } : {}),
      devices: items.map(deviceRow),
    };
  },
};

// --- get_device ----------------------------------------------------------------

const getDeviceInput = z
  .object({
    workspace_id: workspaceField,
    device: z.string().min(1).describe("Device ID or exact name."),
  })
  .strict();

export const getDevice: ToolDefinition<z.infer<typeof getDeviceInput>> = {
  name: "get_device",
  description:
    "Details of one device: status, tags, metadata, groups and the channels it is connected to. Never returns device keys or secrets.",
  input: getDeviceInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const device = await resolveDevice(call, input.device);
    let connections: unknown[] | null = null;
    try {
      const policies = await listDevicePolicies(
        call.deps.gql,
        tenantId,
        device.id,
      );
      const pairs = connectionsFromPolicies(policies);
      let names = new Map<string, string>();
      if (pairs.length > 0) {
        const { resources } = await call.deps.gql<{
          resources: { items: Channel[] };
        }>({
          query: CHANNELS_QUERY,
          variables: { tenantId, limit: 200, offset: 0 },
        });
        names = new Map(resources.items.map((c) => [c.id, channelLabel(c)]));
      }
      connections = pairs.map((pair) => ({
        channelId: pair.channelId,
        channelName: names.get(pair.channelId) ?? null,
        publish: pair.publish,
        subscribe: pair.subscribe,
      }));
    } catch {
      // Viewers may not read policies; the rest is still useful.
      connections = null;
    }
    return {
      ...deviceRow(device),
      updatedAt: device.updatedAt,
      metadata: deviceMetadata(device),
      connections,
      ...(connections === null
        ? { note: "Connections are not visible with this role." }
        : {}),
    };
  },
};

// --- list_channels -------------------------------------------------------------

const listChannelsInput = z
  .object({
    workspace_id: workspaceField,
    search: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe("Text in the name, route or tags."),
    limit: limitField,
  })
  .strict();

export const listChannels: ToolDefinition<z.infer<typeof listChannelsInput>> = {
  name: "list_channels",
  description:
    "Lists channels in the workspace with their route and whether messages are stored (only stored channels have readable history).",
  input: listChannelsInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const limit = capped(input.limit, call.deps.maxRows);
    const { resources } = await call.deps.gql<{
      resources: { total: number; items: Channel[] };
    }>({
      query: CHANNELS_QUERY,
      variables: { tenantId, q: input.search, limit, offset: 0 },
    });
    const items = resources.items.slice(0, limit);
    return {
      total: resources.total,
      truncated: resources.total > items.length,
      channels: items.map(channelRow),
    };
  },
};

// --- list_groups ---------------------------------------------------------------

const listGroupsInput = z
  .object({ workspace_id: workspaceField, limit: limitField })
  .strict();

export const listGroups: ToolDefinition<z.infer<typeof listGroupsInput>> = {
  name: "list_groups",
  description:
    "Lists device groups in the workspace with their full path (parent / child).",
  input: listGroupsInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const limit = capped(input.limit, call.deps.maxRows);
    const groups = await fetchAllObjectGroups(call.deps.gql, tenantId);
    const byId = new Map(groups.map((g) => [g.id, g]));
    const path = (id: string) => {
      const names: string[] = [];
      const seen = new Set<string>();
      for (
        let g = byId.get(id);
        g && !seen.has(g.id);
        g = g.parentId ? byId.get(g.parentId) : undefined
      ) {
        seen.add(g.id);
        names.unshift(g.name);
      }
      return names.join(" / ");
    };
    const items = groups.slice(0, limit);
    return {
      total: groups.length,
      truncated: groups.length > items.length,
      groups: items.map((g) => ({
        id: g.id,
        name: g.name,
        path: path(g.id),
        parentId: g.parentId,
        description: g.description,
        status: g.status,
      })),
    };
  },
};

// --- get_dashboard_list ------------------------------------------------------

const dashboardListInput = z
  .object({ workspace_id: workspaceField, limit: limitField })
  .strict();

export const getDashboardList: ToolDefinition<
  z.infer<typeof dashboardListInput>
> = {
  name: "get_dashboard_list",
  description: "Lists the workspace's dashboards with their widget counts.",
  input: dashboardListInput,
  ability: "view",
  async handler(input, call) {
    const tenantId = requireWorkspace(call);
    const limit = capped(input.limit, call.deps.maxRows);
    const { resources } = await call.deps.gql<{
      resources: { total: number; items: Dashboard[] };
    }>({ query: DASHBOARDS_QUERY, variables: { tenantId } });
    const items = resources.items
      .filter((d) => d.tenantId === tenantId)
      .slice(0, limit);
    return {
      total: resources.total,
      truncated: resources.total > items.length,
      dashboards: items.map((d) => ({
        id: d.id,
        name: dashboardName(d),
        widgets: parseLayout(d.attributes).length,
        updatedAt: d.updatedAt ?? d.createdAt,
      })),
    };
  },
};

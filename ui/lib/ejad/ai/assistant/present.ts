// What the in-app assistant does with a tool result: a compact copy for the
// model (summaries, not long raw lists; chart points never), and tables or
// charts for the browser. Results are already stripped of secrets by the
// tools runner.

import type {
  AssistantNotice,
  AssistantView,
  TableColumn,
} from "@/lib/ejad/ai/assistant/types";
import type { ToolResult } from "@/lib/ejad/ai/tools/types";

/** Most rows in a table under an answer, and raw rows given to the model. */
export const VIEW_MAX_ROWS = 20;
export const MODEL_MAX_ROWS = 20;

type Obj = Record<string, unknown>;
type Cell = string | number | boolean | null;

const isObj = (v: unknown): v is Obj =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const cell = (v: unknown): Cell =>
  typeof v === "string" ||
  typeof v === "number" ||
  typeof v === "boolean" ||
  v === null
    ? v
    : v === undefined
      ? null
      : JSON.stringify(v);

function channelName(data: Obj): string | null {
  return isObj(data.channel) ? str(data.channel.name) : null;
}

function table(
  source: Extract<AssistantView, { kind: "table" }>["source"],
  data: Obj,
  columns: TableColumn[],
  rows: Cell[][],
): AssistantView | null {
  if (rows.length === 0) return null;
  return {
    kind: "table",
    source,
    channel: channelName(data),
    from: str(data.from),
    to: str(data.to),
    columns,
    rows: rows.slice(0, VIEW_MAX_ROWS),
    more: Math.max(0, rows.length - VIEW_MAX_ROWS),
  };
}

export type Presented = {
  /** What the model gets back for this call. */
  forModel: unknown;
  views: AssistantView[];
  notice?: AssistantNotice;
};

/** A measurement summary without the latest row's extra fields. */
function compactSummary(entry: unknown) {
  if (!isObj(entry)) return entry;
  const latest = isObj(entry.latest) ? entry.latest : null;
  return {
    name: entry.name,
    unit: entry.unit,
    count: entry.count,
    min: entry.min,
    max: entry.max,
    avg: entry.avg,
    latest: latest ? { time: latest.time, value: latest.value } : null,
    ...(typeof entry.trueCount === "number"
      ? { trueCount: entry.trueCount }
      : {}),
    ...(typeof entry.ago === "string"
      ? { latestAgo: entry.ago, minutesAgo: entry.minutesAgo }
      : {}),
  };
}

function presentMessages(data: Obj): Presented {
  const p = isObj(data.presentation) ? data.presentation : null;
  const { presentation: _drop, messages, summary, ...rest } = data;
  const rows = arr(messages);
  const measurements = arr(p?.summary ?? summary).map(compactSummary);
  const forModel: Obj = {
    ...rest,
    ...(p
      ? {
          rowsRead: p.rowsRead,
          complete: p.complete,
          ...(p.complete === false && str(p.readFrom)
            ? { readFrom: p.readFrom }
            : {}),
        }
      : {}),
    measurements,
    ...(rows.length > 0 && rows.length <= MODEL_MAX_ROWS
      ? { messages: rows }
      : {}),
  };
  const views: AssistantView[] = [];
  const series = arr(p?.series).filter(
    (
      s,
    ): s is { name: string; unit: string | null; points: [number, number][] } =>
      isObj(s) && typeof s.name === "string" && arr(s.points).length >= 2,
  );
  if (series.length > 0 && str(data.from) && str(data.to))
    views.push({
      kind: "chart",
      channel: channelName(data),
      from: data.from as string,
      to: data.to as string,
      series,
    });
  else {
    const t = table(
      "summary",
      data,
      ["name", "count", "min", "max", "avg", "unit"],
      measurements
        .filter(isObj)
        .map((m) => [
          cell(m.name),
          cell(m.count),
          cell(m.min),
          cell(m.max),
          cell(m.avg),
          cell(m.unit),
        ]),
    );
    if (t) views.push(t);
  }
  return {
    forModel,
    views,
    ...(measurements.length === 0 ? { notice: "NO_DATA" as const } : {}),
  };
}

/** The model's copy and the browser's views of one tool result. */
export function presentToolResult(name: string, result: ToolResult): Presented {
  if (!result.ok) {
    const { code, message } = result.error;
    return {
      forModel: { ok: false, error: { code, message } },
      views: [],
      ...(name === "send_command" &&
      (code === "FORBIDDEN" || code === "READ_ONLY_TOKEN")
        ? { notice: "COMMAND_FORBIDDEN" as const }
        : {}),
    };
  }
  const data = isObj(result.data) ? result.data : {};
  switch (name) {
    case "query_messages":
      return presentMessages(data);
    case "diagnose_device":
      return presentDiagnosis(data);
    case "propose_dashboard":
      return presentDraft(data);
    case "get_latest_values": {
      const values = arr(data.values).filter(isObj);
      const view = table(
        "latest",
        data,
        ["name", "value", "unit", "time"],
        values.map((v) => [
          cell(v.name),
          cell(v.value),
          cell(v.unit),
          cell(v.time),
        ]),
      );
      return { forModel: data, views: view ? [view] : [] };
    }
    case "list_silent_devices": {
      const silent = arr(data.silent).filter(isObj);
      const view = table(
        "silent",
        data,
        ["device", "status"],
        silent.map((d) => [cell(d.name), cell(d.status)]),
      );
      return {
        forModel: {
          ...data,
          silent: silent.map((d) => ({ id: d.id, name: d.name })),
        },
        views: view ? [view] : [],
      };
    }
    case "list_devices": {
      const devices = arr(data.devices).filter(isObj);
      const view = table(
        "devices",
        data,
        ["device", "status"],
        devices.map((d) => [cell(d.name), cell(d.status)]),
      );
      return { forModel: data, views: view ? [view] : [] };
    }
    default:
      return { forModel: data, views: [] };
  }
}

/** The checklist for the browser; causes and fixes in English for the model. */
function presentDiagnosis(data: Obj): Presented {
  const checks = arr(data.checks).filter(isObj);
  const device = isObj(data.device) ? data.device : {};
  const view: AssistantView = {
    kind: "diagnosis",
    device: {
      id: str(device.id) ?? "",
      name: str(device.name) ?? "",
      status: str(device.status) ?? "",
    },
    checkedAt: str(data.checkedAt) ?? new Date().toISOString(),
    checks: checks.map((c) => ({
      check: c.check as never,
      status: c.status as never,
      code: str(c.code) ?? "",
      ...(isObj(c.channel) ? { channel: c.channel as never } : {}),
      ...(isObj(c.vars) ? { vars: c.vars as never } : {}),
      ...(str(c.link) ? { link: c.link as never } : {}),
    })),
    canFix: data.canFix === true,
  };
  return {
    forModel: {
      device: data.device,
      checkedAt: data.checkedAt,
      summary: data.summary,
      checks: checks.map((c) => ({
        check: c.check,
        status: c.status,
        ...(isObj(c.channel) ? { channel: c.channel.name } : {}),
        cause: c.cause,
        ...(c.fix ? { fix: c.fix } : {}),
        ...(c.link === "credentials"
          ? { where: "device page → Credentials tab (Reveal or Rotate)" }
          : {}),
      })),
      canFix: data.canFix,
      fixesOffered: arr(data.fixes).length,
      note: data.note,
    },
    views: [view],
  };
}

/** The draft card for the browser; a compact copy for the model. */
function presentDraft(data: Obj): Presented {
  const dashboard = isObj(data.dashboard) ? data.dashboard : null;
  const view: AssistantView = {
    kind: "dashboard_draft",
    draftId: str(data.draftId) ?? "",
    mode: data.mode === "update" ? "update" : "create",
    title: str(data.title) ?? "",
    dashboard: dashboard
      ? { id: str(dashboard.id) ?? "", name: str(dashboard.name) ?? "" }
      : null,
    layout: arr(data.layout) as never,
    channels: (isObj(data.channels) ? data.channels : {}) as never,
    changes: arr(data.changes) as never,
    skipped: arr(data.skipped).length,
    canSave: data.canSave === true,
    expiresAt: str(data.expiresAt) ?? "",
  };
  const { layout: _layout, channels: _channels, draftId: _id, ...rest } = data;
  return { forModel: rest, views: [view] };
}

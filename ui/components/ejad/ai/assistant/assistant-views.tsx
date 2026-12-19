"use client";

import { DashboardDraftCard } from "@/components/ejad/ai/assistant/dashboard-draft-card";
import { DiagnosisBlock } from "@/components/ejad/ai/assistant/diagnosis-view";
import { SeriesLineChart } from "@/components/ejad/dashboards/widgets";
import { useI18n } from "@/components/ejad/i18n-provider";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import type { AssistantView } from "@/lib/ejad/ai/assistant/types";
import { formatReading, type SeriesRow } from "@/lib/ejad/dashboards";
import type { MessageKey } from "@/lib/ejad/i18n/messages";

/** Rows keyed t, s0, s1… for SeriesLineChart. */
export function chartRows(
  series: Extract<AssistantView, { kind: "chart" }>["series"],
): SeriesRow[] {
  const byTime = new Map<number, SeriesRow>();
  series.forEach((s, index) => {
    for (const [t, v] of s.points) {
      const row = byTime.get(t) ?? ({ t } as SeriesRow);
      row[`s${index}`] = v;
      byTime.set(t, row);
    }
  });
  return [...byTime.values()].sort((a, b) => a.t - b.t);
}

function Caption({
  title,
  channel,
  from,
  to,
}: {
  title?: string;
  channel: string | null;
  from: string | null;
  to: string | null;
}) {
  const { format } = useI18n();
  const range =
    from && to
      ? `${format.date(from, "dateTime")} – ${format.date(to, "time")}`
      : null;
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 text-xs text-muted-foreground">
      {title ? (
        <span className="font-medium text-foreground">{title}</span>
      ) : null}
      {channel ? <span dir="ltr">{channel}</span> : null}
      {range ? <span>{range}</span> : null}
    </div>
  );
}

function CellValue({ value, column }: { value: unknown; column: string }) {
  const { format } = useI18n();
  if (value === null || value === undefined) return "—";
  if (column === "time" && typeof value === "string")
    return <>{format.date(value, "timeSeconds")}</>;
  if (typeof value === "number") return <>{formatReading(value)}</>;
  if (typeof value === "boolean") return <span dir="ltr">{String(value)}</span>;
  return <span dir="ltr">{String(value)}</span>;
}

export function AssistantViewBlock({
  view,
  workspaceId,
}: {
  view: AssistantView;
  /** The chat's workspace (dashboard draft previews). */
  workspaceId: string | null;
}) {
  const { t } = useI18n();
  if (view.kind === "diagnosis") return <DiagnosisBlock view={view} />;
  if (view.kind === "dashboard_draft")
    return workspaceId ? (
      <DashboardDraftCard view={view} workspaceId={workspaceId} />
    ) : null;
  if (view.kind === "chart") {
    const labels = view.series.map((s) =>
      s.unit ? `${s.name} (${s.unit})` : s.name,
    );
    return (
      <figure className="grid gap-1 rounded-lg border p-2">
        <div className="h-44">
          <SeriesLineChart
            rows={chartRows(view.series)}
            labels={labels}
            domain={[Date.parse(view.from), Date.parse(view.to)]}
          />
        </div>
        <figcaption>
          <Caption channel={view.channel} from={view.from} to={view.to} />
        </figcaption>
      </figure>
    );
  }
  return (
    <figure className="grid gap-1 rounded-lg border p-2">
      <figcaption>
        <Caption
          title={t(`assistant.view.${view.source}` as MessageKey)}
          channel={view.channel}
          from={view.from}
          to={view.to}
        />
      </figcaption>
      <div className="overflow-x-auto">
        <Table className="text-xs">
          <TableHeader>
            <TableRow>
              {view.columns.map((column) => (
                <TableHead key={column} className="h-8">
                  {t(`assistant.col.${column}` as MessageKey)}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {view.rows.map((row, r) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: rows have no id
              <TableRow key={r}>
                {row.map((value, c) => (
                  <TableCell key={view.columns[c]} className="py-1">
                    <CellValue value={value} column={view.columns[c]} />
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {view.more > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("assistant.view.more", { count: view.more })}
        </p>
      ) : null}
    </figure>
  );
}

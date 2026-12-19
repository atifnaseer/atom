"use client";

import {
  ArrowLeft,
  ArrowRight,
  DatabaseZap,
  GripVertical,
  MoreVertical,
  Pencil,
  Trash2,
} from "lucide-react";
import Link from "next/link";
import { ExplainButton } from "@/components/ejad/ai/assistant/assistant-panel";
import { useStoreState } from "@/components/ejad/dashboards/use-widget-data";
import {
  DeviceStatusWidgetView,
  GaugeWidgetView,
  LineChartWidget,
  TableWidgetView,
  ValueWidgetView,
} from "@/components/ejad/dashboards/widgets";
import { useI18n } from "@/components/ejad/i18n-provider";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  type ExplainRequest,
  MAX_EXPLAIN_TITLE,
} from "@/lib/ejad/ai/assistant/types";
import { type Channel, channelLabel } from "@/lib/ejad/channels";
import {
  type ChannelWidget,
  isChannelWidget,
  TIME_RANGE_SPECS,
  WIDGET_SIZES,
  type Widget,
  type WidgetSize,
  widgetTitle,
} from "@/lib/ejad/dashboards";
import { errorCode, errorText } from "@/lib/ejad/errors";
import type { MessageKey } from "@/lib/ejad/i18n/messages";
import { cn } from "@/lib/utils";

/** Columns a widget spans: 1 column on phones, 2 on tablets, 4 on desktops. */
export const WIDGET_SPAN: Record<WidgetSize, string> = {
  small: "col-span-1",
  medium: "col-span-1 md:col-span-2",
  large: "col-span-1 md:col-span-2 xl:col-span-4",
};

const SIZE_KEYS: Record<WidgetSize, { short: MessageKey; long: MessageKey }> = {
  small: { short: "widget.sizeS", long: "widget.small" },
  medium: { short: "widget.sizeM", long: "widget.medium" },
  large: { short: "widget.sizeL", long: "widget.large" },
};

export type WidgetEditing = {
  index: number;
  count: number;
  onEdit: () => void;
  onRemove: () => void;
  onMove: (to: number) => void;
  onResize: (size: WidgetSize) => void;
};

export function WidgetBody({
  widget,
  workspaceId,
}: {
  widget: Widget;
  workspaceId: string;
}) {
  switch (widget.type) {
    case "line":
      return <LineChartWidget widget={widget} />;
    case "value":
      return <ValueWidgetView widget={widget} />;
    case "gauge":
      return <GaugeWidgetView widget={widget} />;
    case "table":
      return <TableWidgetView widget={widget} />;
    case "device_status":
      return <DeviceStatusWidgetView workspaceId={workspaceId} />;
  }
}

/** What "Explain this" sends for a channel widget (ids and settings only). */
export function widgetExplainRequest(
  widget: ChannelWidget,
  title: string,
): ExplainRequest {
  const names =
    widget.type === "line" ? widget.names : widget.name ? [widget.name] : [];
  return {
    kind: "widget",
    widget: widget.type,
    title: [...title].slice(0, MAX_EXPLAIN_TITLE).join(""),
    channelId: widget.channelId,
    names,
    range: widget.type === "line" ? widget.range : "24h",
  };
}

/** A short note when the widget's channel does not store its messages. */
function StoreHint({ channelId }: { channelId: string }) {
  const { t } = useI18n();
  const { data, error } = useStoreState(channelId);
  if (error)
    return (
      <p className="text-xs text-destructive">
        {errorCode(error) === "NOT_FOUND"
          ? t("widget.channelGone")
          : errorText(error)}
      </p>
    );
  if (!data || data.enabled) return null;
  return (
    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <DatabaseZap className="size-3.5 shrink-0" />
      <span>
        {t("widget.storeOff")}{" "}
        <Link
          href={`/channels/${channelId}`}
          className="font-medium text-foreground underline underline-offset-2"
        >
          {t("widget.turnOn")}
        </Link>
      </span>
    </p>
  );
}

export function WidgetCard({
  widget,
  workspaceId,
  channels,
  editing,
  dragging,
  dropTarget,
}: {
  widget: Widget;
  workspaceId: string;
  channels: Channel[] | undefined;
  editing: WidgetEditing | null;
  dragging?: boolean;
  dropTarget?: boolean;
}) {
  const { t, localize } = useI18n();
  const channelId = isChannelWidget(widget) ? widget.channelId : null;
  const channel = channelId
    ? channels?.find((item) => item.id === channelId)
    : undefined;
  const title = localize(widgetTitle(widget));

  return (
    <Card
      className={cn(
        "h-full gap-2 overflow-hidden py-3",
        editing && "border-2 border-dashed border-foreground/20 ring-0",
        dragging && "opacity-40",
        dropTarget && "border-primary",
      )}
    >
      <div className="flex min-w-0 items-start gap-1 px-4">
        {editing ? (
          <GripVertical
            className="mt-0.5 size-4 shrink-0 cursor-grab text-muted-foreground"
            aria-hidden
          />
        ) : null}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium" title={title}>
            {title}
          </h2>
          {channelId ? (
            <p className="truncate text-xs text-muted-foreground">
              {channel ? channelLabel(channel) : t("page.channel.title")}
            </p>
          ) : null}
        </div>
        {editing ? (
          <WidgetEditControls widget={widget} editing={editing} />
        ) : isChannelWidget(widget) ? (
          <ExplainButton
            label={t("assistant.explainWidget", {
              title,
              range: localize(
                TIME_RANGE_SPECS[widget.type === "line" ? widget.range : "24h"]
                  .label,
              ),
            })}
            explain={widgetExplainRequest(widget, title)}
          />
        ) : null}
      </div>
      <div className="min-h-0 flex-1 px-4">
        <WidgetBody widget={widget} workspaceId={workspaceId} />
      </div>
      {channelId ? (
        <div className="px-4 empty:hidden">
          <StoreHint channelId={channelId} />
        </div>
      ) : null}
    </Card>
  );
}

function WidgetEditControls({
  widget,
  editing,
}: {
  widget: Widget;
  editing: WidgetEditing;
}) {
  const { t, localize } = useI18n();
  const title = localize(widgetTitle(widget));
  return (
    <div className="flex shrink-0 items-center gap-1">
      <fieldset
        className="flex rounded-md border p-0.5"
        aria-label={t("widget.sizeOf", { title })}
      >
        {WIDGET_SIZES.map((size) => (
          <button
            key={size}
            type="button"
            className={cn(
              "h-6 w-6 rounded-sm text-xs font-medium",
              widget.size === size
                ? "bg-primary text-primary-foreground"
                : "text-muted-foreground hover:bg-muted",
            )}
            aria-pressed={widget.size === size}
            aria-label={t(SIZE_KEYS[size].long)}
            onClick={() => editing.onResize(size)}
          >
            {t(SIZE_KEYS[size].short)}
          </button>
        ))}
      </fieldset>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon"
            className="size-7"
            aria-label={t("common.actionsFor", { name: title })}
          >
            <MoreVertical />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={editing.onEdit}>
            <Pencil />
            {t("common.edit")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={editing.index === 0}
            onSelect={() => editing.onMove(editing.index - 1)}
          >
            <ArrowLeft className="rtl:rotate-180" />
            {t("widget.moveEarlier")}
          </DropdownMenuItem>
          <DropdownMenuItem
            disabled={editing.index === editing.count - 1}
            onSelect={() => editing.onMove(editing.index + 1)}
          >
            <ArrowRight className="rtl:rotate-180" />
            {t("widget.moveLater")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onSelect={editing.onRemove}>
            <Trash2 />
            {t("common.remove")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

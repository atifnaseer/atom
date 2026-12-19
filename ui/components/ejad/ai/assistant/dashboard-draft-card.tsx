"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  CheckCircle2,
  Eye,
  EyeOff,
  LayoutDashboard,
  Minus,
  Plus,
  Trash2,
  XCircle,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { WidgetBody } from "@/components/ejad/dashboards/widget-card";
import { toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import type { AssistantView } from "@/lib/ejad/ai/assistant/types";
import { type Widget, widgetTitle } from "@/lib/ejad/dashboards";
import { RequestError } from "@/lib/ejad/errors";
import type { MessageKey } from "@/lib/ejad/i18n/messages";

type DraftView = Extract<AssistantView, { kind: "dashboard_draft" }>;
type State = "pending" | "saved" | "discarded" | "expired";

const TYPE_KEY: Record<Widget["type"], MessageKey> = {
  line: "widget.type.line",
  value: "widget.type.value",
  gauge: "widget.type.gauge",
  table: "widget.type.table",
  device_status: "widget.type.deviceStatus",
};

function measurements(widget: Widget): string[] {
  switch (widget.type) {
    case "line":
      return widget.names;
    case "value":
    case "gauge":
      return [widget.name];
    case "table":
      return widget.name ? [widget.name] : [];
    default:
      return [];
  }
}

/**
 * A dashboard draft from the assistant: the widgets (or, for a change, the
 * list of changes), an optional live preview, and Create / Apply changes
 * and Discard. Nothing is saved before the user clicks; saving runs in the
 * user's session and needs the Operator or Admin role.
 */
export function DashboardDraftCard({
  view,
  workspaceId,
}: {
  view: DraftView;
  workspaceId: string;
}) {
  const { t } = useI18n();
  const queryClient = useQueryClient();
  const [state, setState] = React.useState<State>(() =>
    Date.parse(view.expiresAt) <= Date.now() ? "expired" : "pending",
  );
  const [saved, setSaved] = React.useState<{ id: string; name: string } | null>(
    null,
  );
  const [preview, setPreview] = React.useState(false);
  const url = `/api/ejad/ai/dashboard-drafts/${view.draftId}`;
  const notFound = (error: unknown) =>
    error instanceof RequestError &&
    (error.code === "NOT_FOUND" || error.code === "DRAFT_OUTDATED");

  const save = useMutation({
    mutationFn: () =>
      requestJson<{ dashboard: { id: string; name: string } }>(url, {
        method: "POST",
      }),
    onSuccess: ({ dashboard }) => {
      setSaved(dashboard);
      setState("saved");
      void queryClient.invalidateQueries({ queryKey: ["ejad-dashboards"] });
      void queryClient.invalidateQueries({
        queryKey: ["ejad-dashboard", dashboard.id],
      });
    },
    onError: (error) => {
      if (notFound(error)) setState("expired");
      toastError(error);
    },
  });
  const discard = useMutation({
    mutationFn: () => requestJson(url, { method: "DELETE" }),
    onSuccess: () => setState("discarded"),
    onError: (error) => {
      if (notFound(error)) setState("expired");
      else toastError(error);
    },
  });
  const busy = save.isPending || discard.isPending;
  const isUpdate = view.mode === "update";
  const channelOf = (widget: Widget) =>
    "channelId" in widget
      ? (view.channels[widget.channelId] ?? widget.channelId)
      : null;

  return (
    <div className="grid gap-3 rounded-lg border border-primary/40 bg-primary/5 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <LayoutDashboard className="size-4" />
        <span className="font-medium">
          {t(isUpdate ? "draft.titleUpdate" : "draft.titleCreate")}
        </span>
        <span dir="auto" className="text-sm text-muted-foreground">
          {view.title}
        </span>
      </div>

      {isUpdate ? (
        <ul className="grid gap-1 text-sm">
          {view.changes.map((change, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: changes never move
            <li key={index} className="flex items-start gap-2">
              {change.op === "add" ? (
                <Plus className="mt-0.5 size-4 shrink-0 text-green-600" />
              ) : (
                <Minus className="mt-0.5 size-4 shrink-0 text-destructive" />
              )}
              <span>
                {t(change.op === "add" ? "draft.add" : "draft.remove", {
                  type: t(TYPE_KEY[change.type]),
                  title: change.title,
                })}
                {change.op === "add" && change.channel ? (
                  <span
                    dir="ltr"
                    className="ms-1 text-xs text-muted-foreground"
                  >
                    ({change.channel})
                  </span>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <div className="grid gap-1">
        <span className="text-xs text-muted-foreground">
          {t("draft.widgets", { count: view.layout.length })}
        </span>
        <ul className="grid gap-1 text-sm">
          {view.layout.map((widget) => (
            <li key={widget.id} className="grid">
              <span>
                <span className="font-medium" dir="auto">
                  {widgetTitle(widget)}
                </span>
                <span className="text-xs text-muted-foreground">
                  {" · "}
                  {t(TYPE_KEY[widget.type])}
                  {" · "}
                  {t(`widget.${widget.size}` as MessageKey)}
                </span>
              </span>
              {channelOf(widget) ? (
                <span
                  dir="ltr"
                  className="text-start text-xs text-muted-foreground"
                >
                  {channelOf(widget)}
                  {measurements(widget).length
                    ? ` — ${measurements(widget).join(", ")}`
                    : ""}
                </span>
              ) : null}
            </li>
          ))}
        </ul>
      </div>

      {view.skipped > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("draft.skipped", { count: view.skipped })}
        </p>
      ) : null}

      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="justify-self-start"
        onClick={() => setPreview((v) => !v)}
      >
        {preview ? <EyeOff /> : <Eye />}
        {t(preview ? "draft.hidePreview" : "draft.showPreview")}
      </Button>
      {preview ? (
        <div className="grid gap-2">
          {view.layout.map((widget) => (
            <div
              key={widget.id}
              className="grid gap-1 rounded-md border bg-background p-2"
            >
              <span className="text-xs font-medium" dir="auto">
                {widgetTitle(widget)}
              </span>
              <div className="h-36">
                <WidgetBody widget={widget} workspaceId={workspaceId} />
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {state === "pending" ? (
        view.canSave ? (
          <>
            <p className="text-xs text-muted-foreground">{t("draft.notice")}</p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => discard.mutate()}
              >
                <Trash2 />
                {t("draft.discard")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => save.mutate()}>
                <CheckCircle2 />
                {save.isPending
                  ? t("draft.saving")
                  : t(isUpdate ? "draft.apply" : "draft.create")}
              </Button>
            </div>
          </>
        ) : (
          <Alert>
            <AlertDescription>{t("draft.cannotSave")}</AlertDescription>
          </Alert>
        )
      ) : (
        <p className="flex flex-wrap items-center gap-2 text-sm">
          {state === "saved" ? (
            <CheckCircle2 className="size-4 text-green-600" />
          ) : (
            <XCircle className="size-4 text-muted-foreground" />
          )}
          {t(
            state === "saved"
              ? isUpdate
                ? "draft.applied"
                : "draft.created"
              : state === "discarded"
                ? "draft.discarded"
                : "draft.expired",
          )}
          {saved ? (
            <Link
              href={`/dashboards/${saved.id}`}
              className="text-primary underline-offset-4 hover:underline"
            >
              {t("draft.open", { name: saved.name })}
            </Link>
          ) : null}
        </p>
      )}
    </div>
  );
}

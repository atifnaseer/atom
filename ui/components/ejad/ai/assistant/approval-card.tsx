"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  Clock,
  Send,
  ShieldAlert,
  Wrench,
  XCircle,
} from "lucide-react";
import type { CardState } from "@/components/ejad/ai/assistant/use-assistant-chat";
import { toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { FixSummary } from "@/lib/ejad/ai/tools/fix-tools";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";
import { RequestError } from "@/lib/ejad/errors";

type Named = { id?: string; name?: string | null };

/** Diagnose fixes (connect_device, set_channel_storage), not commands. */
const FIX_TOOLS = ["connect_device", "set_channel_storage"];

export function isFixConfirmation(confirmation: ConfirmationView) {
  return FIX_TOOLS.includes(confirmation.tool);
}

/** Thrown when Atom does not show the fix after it was applied. */
class FixNotApplied extends Error {}

/**
 * Approve a diagnose fix: the user's approval (server-side, audited), then
 * the change through the existing route in the user's own session, then
 * the outcome, which the server checks against Atom and audits.
 */
async function approveFix(confirmation: ConfirmationView) {
  const base = `/api/ejad/ai/confirmations/${confirmation.id}`;
  await requestJson(base, { method: "POST" });
  const fix = confirmation.summary as FixSummary;
  let ok = true;
  let code: string | undefined;
  try {
    if (fix.action === "connect")
      await requestJson("/api/ejad/connections", {
        method: "POST",
        body: {
          deviceIds: [fix.device.id],
          channelIds: [fix.channel.id],
          types: [fix.type],
        },
      });
    else
      await requestJson(`/api/ejad/channels/${fix.channel.id}/store`, {
        method: "PUT",
        body: { enabled: true },
      });
  } catch (error) {
    ok = false;
    code = error instanceof RequestError ? error.code : undefined;
  }
  const result = await requestJson<{ applied: boolean }>(`${base}/result`, {
    method: "POST",
    body: { ok, ...(code ? { code } : {}) },
  });
  if (!result.applied) throw new FixNotApplied();
}

/** Approve: the user's own approval, then the app sends in their session. */
async function approve(confirmation: ConfirmationView) {
  if (confirmation.origin === "mcp") {
    await requestJson(`/api/ejad/ai/agent-requests/${confirmation.id}`, {
      method: "POST",
    });
    return;
  }
  await requestJson(`/api/ejad/ai/confirmations/${confirmation.id}`, {
    method: "POST",
  });
  await requestJson(`/api/ejad/ai/confirmations/${confirmation.id}/send`, {
    method: "POST",
  });
}

async function decline(confirmation: ConfirmationView) {
  const url =
    confirmation.origin === "mcp"
      ? `/api/ejad/ai/agent-requests/${confirmation.id}`
      : `/api/ejad/ai/confirmations/${confirmation.id}`;
  await requestJson(url, { method: "DELETE" });
}

const expired = (error: unknown) =>
  error instanceof RequestError && error.code === "NOT_FOUND";

/**
 * A command waiting for the user: workspace, sender device, channel and
 * payload, with Approve and Decline. Nothing is sent before Approve.
 */
export function ApprovalCard({
  confirmation,
  workspaceName,
  canApprove,
  state,
  onState,
}: {
  confirmation: ConfirmationView;
  workspaceName: string;
  canApprove: boolean;
  state: CardState;
  onState: (state: CardState) => void;
}) {
  const { t, format } = useI18n();
  const queryClient = useQueryClient();
  const isFix = isFixConfirmation(confirmation);
  const summary = confirmation.summary as {
    device?: Named;
    channel?: Named;
    payload?: unknown;
  };
  const fix = isFix ? (confirmation.summary as FixSummary) : null;
  const approveMutation = useMutation({
    mutationFn: () =>
      isFix ? approveFix(confirmation) : approve(confirmation),
    onSuccess: () => {
      onState("sent");
      if (isFix) void queryClient.invalidateQueries();
    },
    onError: (error) => {
      if (expired(error)) onState("expired");
      else {
        onState("failed");
        if (!(error instanceof FixNotApplied)) toastError(error);
      }
    },
  });
  const declineMutation = useMutation({
    mutationFn: () => decline(confirmation),
    onSuccess: () => onState("declined"),
    onError: (error) => {
      if (expired(error)) onState("expired");
      else toastError(error);
    },
  });
  const busy = approveMutation.isPending || declineMutation.isPending;
  const outdated =
    state === "pending" && Date.parse(confirmation.expiresAt) <= Date.now();
  const shown: CardState = outdated ? "expired" : state;

  return (
    <div className="grid gap-3 rounded-lg border border-amber-500/50 bg-amber-500/5 p-3">
      <div className="flex flex-wrap items-center gap-2">
        {isFix ? (
          <Wrench className="size-4 text-amber-600" />
        ) : (
          <ShieldAlert className="size-4 text-amber-600" />
        )}
        <span className="font-medium">
          {t(isFix ? "fix.title" : "approval.title")}
        </span>
        {confirmation.origin === "mcp" ? (
          <Badge variant="secondary">
            <Bot />
            {t("approval.fromAgent")}
          </Badge>
        ) : null}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">{t("aiRequest.workspace")}</dt>
        <dd>{workspaceName}</dd>
        {fix?.action === "connect" || !isFix ? (
          <>
            <dt className="text-muted-foreground">
              {t(isFix ? "aiRequest.device" : "approval.sender")}
            </dt>
            <dd dir="ltr" className="text-start">
              {summary.device?.name ?? summary.device?.id ?? "—"}
            </dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{t("aiRequest.channel")}</dt>
        <dd dir="ltr" className="text-start">
          {summary.channel?.name ?? summary.channel?.id ?? "—"}
        </dd>
        {fix ? (
          <>
            <dt className="text-muted-foreground">{t("fix.change")}</dt>
            <dd>
              {fix.action === "connect"
                ? t(
                    fix.type === "publish"
                      ? "fix.connectPublish"
                      : "fix.connectSubscribe",
                  )
                : t("fix.storeOn")}
            </dd>
          </>
        ) : null}
        {shown === "pending" ? (
          <>
            <dt className="text-muted-foreground">{t("aiRequest.expires")}</dt>
            <dd>{format.relative(confirmation.expiresAt)}</dd>
          </>
        ) : null}
      </dl>
      {isFix ? null : (
        <div className="grid gap-1">
          <span className="text-xs text-muted-foreground">
            {t("aiRequest.payload")}
          </span>
          <pre
            dir="ltr"
            className="max-h-40 overflow-auto rounded-md border bg-muted p-2 font-mono text-xs"
          >
            {JSON.stringify(summary.payload ?? null, null, 2)}
          </pre>
        </div>
      )}
      {shown === "pending" ? (
        canApprove ? (
          <>
            <p className="text-xs text-muted-foreground">
              {t(isFix ? "fix.notice" : "approval.notice")}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => declineMutation.mutate()}
              >
                <XCircle />
                {declineMutation.isPending
                  ? t("aiRequest.declining")
                  : t("aiRequest.decline")}
              </Button>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => approveMutation.mutate()}
              >
                {isFix ? <Wrench /> : <Send className="rtl:-scale-x-100" />}
                {approveMutation.isPending
                  ? t(isFix ? "fix.applying" : "approval.approving")
                  : t("approval.approve")}
              </Button>
            </div>
          </>
        ) : (
          <Alert variant="destructive">
            <AlertDescription>
              {t(isFix ? "fix.cannotApprove" : "aiRequest.cannotApprove")}
            </AlertDescription>
          </Alert>
        )
      ) : (
        <p className="flex items-center gap-2 text-sm">
          {shown === "sent" ? (
            <CheckCircle2 className="size-4 text-green-600" />
          ) : shown === "expired" ? (
            <Clock className="size-4 text-muted-foreground" />
          ) : (
            <XCircle className="size-4 text-muted-foreground" />
          )}
          {t(
            shown === "sent"
              ? isFix
                ? "fix.applied"
                : "approval.sent"
              : shown === "declined"
                ? isFix
                  ? "fix.declined"
                  : "approval.declined"
                : shown === "expired"
                  ? "approval.expired"
                  : isFix
                    ? "fix.failed"
                    : "approval.failed",
          )}
        </p>
      )}
    </div>
  );
}

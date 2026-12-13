"use client";

import { useMutation } from "@tanstack/react-query";
import {
  Bot,
  CheckCircle2,
  Clock,
  Send,
  ShieldAlert,
  XCircle,
} from "lucide-react";
import type { CardState } from "@/components/ejad/ai/assistant/use-assistant-chat";
import { toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";
import { RequestError } from "@/lib/ejad/errors";

type Named = { id?: string; name?: string | null };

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
  const summary = confirmation.summary as {
    device?: Named;
    channel?: Named;
    payload?: unknown;
  };
  const approveMutation = useMutation({
    mutationFn: () => approve(confirmation),
    onSuccess: () => onState("sent"),
    onError: (error) => {
      if (expired(error)) onState("expired");
      else {
        onState("failed");
        toastError(error);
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
        <ShieldAlert className="size-4 text-amber-600" />
        <span className="font-medium">{t("approval.title")}</span>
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
        <dt className="text-muted-foreground">{t("approval.sender")}</dt>
        <dd dir="ltr" className="text-start">
          {summary.device?.name ?? summary.device?.id ?? "—"}
        </dd>
        <dt className="text-muted-foreground">{t("aiRequest.channel")}</dt>
        <dd dir="ltr" className="text-start">
          {summary.channel?.name ?? summary.channel?.id ?? "—"}
        </dd>
        {shown === "pending" ? (
          <>
            <dt className="text-muted-foreground">{t("aiRequest.expires")}</dt>
            <dd>{format.relative(confirmation.expiresAt)}</dd>
          </>
        ) : null}
      </dl>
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
      {shown === "pending" ? (
        canApprove ? (
          <>
            <p className="text-xs text-muted-foreground">
              {t("approval.notice")}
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
                <Send className="rtl:-scale-x-100" />
                {approveMutation.isPending
                  ? t("approval.approving")
                  : t("approval.approve")}
              </Button>
            </div>
          </>
        ) : (
          <Alert variant="destructive">
            <AlertDescription>{t("aiRequest.cannotApprove")}</AlertDescription>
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
              ? "approval.sent"
              : shown === "declined"
                ? "approval.declined"
                : shown === "expired"
                  ? "approval.expired"
                  : "approval.failed",
          )}
        </p>
      )}
    </div>
  );
}

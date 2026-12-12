"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Bot, CheckCircle2, Send, XCircle } from "lucide-react";
import * as React from "react";
import { ErrorAlert, toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { PageHeader } from "@/components/ejad/page-header";
import { requestJson } from "@/components/ejad/request-json";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";

type Named = { id: string; name?: string | null };
type Loaded = {
  request: ConfirmationView;
  workspace: { id: string; name: string | null };
  canApprove: boolean;
};

/** The user's answer to a command an AI agent asked for over MCP. */
export function AgentRequestView({ id }: { id: string }) {
  const { t, format } = useI18n();
  const [done, setDone] = React.useState<"sent" | "declined" | null>(null);
  const url = `/api/ejad/ai/agent-requests/${id}`;

  const { data, error, isPending, refetch } = useQuery({
    queryKey: ["ejad-ai-request", id],
    enabled: done === null,
    retry: false,
    queryFn: ({ signal }) => requestJson<Loaded>(url, { signal }),
  });

  const approve = useMutation({
    mutationFn: () => requestJson(url, { method: "POST" }),
    onSuccess: () => setDone("sent"),
    onError: (err) => toastError(err),
  });
  const decline = useMutation({
    mutationFn: () => requestJson(url, { method: "DELETE" }),
    onSuccess: () => setDone("declined"),
    onError: (err) => toastError(err),
  });
  const busy = approve.isPending || decline.isPending;

  const summary = data?.request.summary as
    | { device?: Named; channel?: Named; payload?: unknown }
    | undefined;

  return (
    <div className="grid max-w-2xl grid-cols-1 gap-6">
      <PageHeader
        icon={Bot}
        title={t("page.aiRequest.title")}
        description={t("page.aiRequest.description")}
      />
      {done ? (
        <Alert>
          {done === "sent" ? <CheckCircle2 /> : <XCircle />}
          <AlertDescription>
            {done === "sent" ? t("aiRequest.sent") : t("aiRequest.declined")}
          </AlertDescription>
        </Alert>
      ) : error ? (
        <ErrorAlert
          title={t("aiRequest.loadFailed")}
          error={error}
          onRetry={() => refetch()}
        />
      ) : isPending || !data ? (
        <Skeleton className="h-56 rounded-xl" />
      ) : (
        <Card>
          <CardContent className="grid gap-4">
            <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm">
              <dt className="text-muted-foreground">
                {t("aiRequest.workspace")}
              </dt>
              <dd>{data.workspace.name ?? data.workspace.id}</dd>
              <dt className="text-muted-foreground">{t("aiRequest.device")}</dt>
              <dd>
                {summary?.device?.name ?? "—"}{" "}
                <code dir="ltr" className="text-xs text-muted-foreground">
                  {summary?.device?.id}
                </code>
              </dd>
              <dt className="text-muted-foreground">
                {t("aiRequest.channel")}
              </dt>
              <dd>
                {summary?.channel?.name ?? "—"}{" "}
                <code dir="ltr" className="text-xs text-muted-foreground">
                  {summary?.channel?.id}
                </code>
              </dd>
              <dt className="text-muted-foreground">
                {t("aiRequest.expires")}
              </dt>
              <dd>{format.relative(data.request.expiresAt)}</dd>
            </dl>
            <div className="grid gap-1">
              <span className="text-sm text-muted-foreground">
                {t("aiRequest.payload")}
              </span>
              <pre
                dir="ltr"
                className="overflow-x-auto rounded-md border bg-muted p-3 font-mono text-xs"
              >
                {JSON.stringify(summary?.payload ?? null, null, 2)}
              </pre>
            </div>
            {data.canApprove ? null : (
              <Alert variant="destructive">
                <AlertDescription>
                  {t("aiRequest.cannotApprove")}
                </AlertDescription>
              </Alert>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => decline.mutate()}
              >
                <XCircle />
                {decline.isPending
                  ? t("aiRequest.declining")
                  : t("aiRequest.decline")}
              </Button>
              <Button
                disabled={busy || !data.canApprove}
                onClick={() => approve.mutate()}
              >
                <Send className="rtl:-scale-x-100" />
                {approve.isPending
                  ? t("aiRequest.approving")
                  : t("aiRequest.approve")}
              </Button>
            </div>
          </CardContent>
        </Card>
      )}
    </div>
  );
}

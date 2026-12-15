"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw, Sparkles } from "lucide-react";
import type * as React from "react";
import { useAssistant } from "@/components/ejad/ai/assistant/assistant-panel";
import { toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

type InsightsAnswer =
  | {
      state: "ready";
      generatedAt: string;
      insights: { en: string[]; ar: string[] };
      canRefresh: boolean;
    }
  | {
      state: "budget" | "failed" | "none";
      generatedAt?: string;
      canRefresh: boolean;
    };

const INSIGHTS_KEY = "ejad-ai-insights";
const URL = "/api/ejad/ai/insights";

/**
 * AI insights on Home: up to 3 observations about the last 24 hours. The
 * server generates them at most every 6 hours and caches them; loading
 * this card costs no tokens while they are fresh. Hidden when AI is off.
 */
export function AiInsightsCard({ workspaceId }: { workspaceId: string }) {
  const { available } = useAssistant();
  if (!available) return null;
  return <Insights workspaceId={workspaceId} />;
}

function Insights({ workspaceId }: { workspaceId: string }) {
  const { t, locale, format } = useI18n();
  const queryClient = useQueryClient();
  const queryKey = [INSIGHTS_KEY, workspaceId];
  const { data, isPending, error } = useQuery({
    queryKey,
    retry: false,
    staleTime: 5 * 60_000,
    refetchOnWindowFocus: false,
    queryFn: ({ signal }) => requestJson<InsightsAnswer>(URL, { signal }),
  });
  const refresh = useMutation({
    mutationFn: () => requestJson<InsightsAnswer>(URL, { method: "POST" }),
    onSuccess: (answer) => queryClient.setQueryData(queryKey, answer),
    onError: (err) => toastError(err),
  });
  const busy = isPending || refresh.isPending;

  let body: React.ReactNode;
  if (busy)
    body = (
      <div className="grid gap-2" aria-busy="true">
        <p className="text-xs text-muted-foreground">
          {t("insights.generating")}
        </p>
        {[0, 1, 2].map((key) => (
          <Skeleton key={key} className="h-5" />
        ))}
      </div>
    );
  else if (data?.state === "budget")
    body = (
      <p className="text-sm text-muted-foreground">{t("insights.budget")}</p>
    );
  else if (error || data?.state !== "ready")
    body = (
      <p className="text-sm text-muted-foreground">{t("insights.failed")}</p>
    );
  else {
    const items = data.insights[locale] ?? data.insights.en;
    body = (
      <ul className="grid list-disc gap-1.5 ps-5 text-sm">
        {items.map((item) => (
          <li key={item} dir="auto">
            {item}
          </li>
        ))}
      </ul>
    );
  }

  const generatedAt =
    !busy && data?.state === "ready" ? new Date(data.generatedAt) : null;
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2 px-4">
        <CardTitle className="flex items-center gap-2 text-base">
          <Sparkles className="size-4 text-primary" />
          {t("insights.title")}
        </CardTitle>
        <div className="flex items-center gap-2">
          {generatedAt ? (
            <span
              className="text-xs text-muted-foreground"
              title={format.date(generatedAt, "dateTime")}
            >
              {t("insights.generatedAt", {
                time: format.relative(generatedAt),
              })}
            </span>
          ) : null}
          {data?.canRefresh ? (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => refresh.mutate()}
            >
              <RefreshCw className={busy ? "animate-spin" : undefined} />
              {t("insights.refresh")}
            </Button>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="grid gap-2 px-4">
        {body}
        <p className="text-xs text-muted-foreground">{t("insights.note")}</p>
      </CardContent>
    </Card>
  );
}

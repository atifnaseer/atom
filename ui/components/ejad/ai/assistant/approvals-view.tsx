"use client";

import { useQuery } from "@tanstack/react-query";
import { ShieldCheck } from "lucide-react";
import * as React from "react";
import { useTenant } from "@/components/app-shell/tenant-provider";
import { ApprovalCard } from "@/components/ejad/ai/assistant/approval-card";
import type { CardState } from "@/components/ejad/ai/assistant/use-assistant-chat";
import { EmptyState } from "@/components/ejad/empty-state";
import { ErrorAlert } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { NoWorkspace } from "@/components/ejad/no-workspace";
import { PageHeader } from "@/components/ejad/page-header";
import { requestJson } from "@/components/ejad/request-json";
import { Skeleton } from "@/components/ui/skeleton";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";
import { GLOBAL_TENANT } from "@/lib/tenant/context";

type Loaded = {
  workspaceId: string;
  canApprove: boolean;
  approvals: ConfirmationView[];
};

/**
 * The user's own pending AI command approvals in the selected workspace:
 * from the in-app assistant and from AI agents (MCP).
 */
export function ApprovalsView() {
  const { t } = useI18n();
  const { selection } = useTenant();
  const workspaceId = selection.id === GLOBAL_TENANT ? null : selection.id;
  // Cards answered here stay visible with their outcome after a refresh.
  const [answered, setAnswered] = React.useState<
    Record<string, { confirmation: ConfirmationView; state: CardState }>
  >({});
  React.useEffect(() => {
    if (workspaceId !== undefined) setAnswered({});
  }, [workspaceId]);
  const { data, error, isPending, refetch } = useQuery({
    queryKey: ["ejad-ai-approvals", workspaceId],
    enabled: workspaceId !== null,
    refetchInterval: 15_000,
    queryFn: ({ signal }) =>
      requestJson<Loaded>("/api/ejad/ai/confirmations", { signal }),
  });

  const header = (
    <PageHeader
      icon={ShieldCheck}
      title={t("page.aiApprovals.title")}
      description={t("page.aiApprovals.description")}
    />
  );
  if (!workspaceId) return <NoWorkspace page="aiApprovals" />;

  const pending =
    data?.workspaceId === workspaceId && Array.isArray(data.approvals)
      ? data.approvals
      : [];
  const approvals = [
    ...pending.filter((c) => !answered[c.id]),
    ...Object.values(answered).map((a) => a.confirmation),
  ].sort((a, b) => a.expiresAt.localeCompare(b.expiresAt));
  return (
    <div className="grid max-w-2xl grid-cols-1 gap-6">
      {header}
      {error ? (
        <ErrorAlert
          title={t("aiApprovals.loadFailed")}
          error={error}
          onRetry={() => refetch()}
        />
      ) : isPending ? (
        <Skeleton className="h-56 rounded-xl" />
      ) : approvals.length === 0 ? (
        <EmptyState
          icon={ShieldCheck}
          title={t("aiApprovals.empty")}
          description={t("aiApprovals.emptyHint")}
        />
      ) : (
        approvals.map((confirmation) => (
          <ApprovalCard
            key={confirmation.id}
            confirmation={confirmation}
            workspaceName={selection.name}
            canApprove={Boolean(data?.canApprove)}
            state={answered[confirmation.id]?.state ?? "pending"}
            onState={(state) =>
              setAnswered((current) => ({
                ...current,
                [confirmation.id]: { confirmation, state },
              }))
            }
          />
        ))
      )}
    </div>
  );
}

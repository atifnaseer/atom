"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Trash2 } from "lucide-react";
import * as React from "react";
import { toast } from "sonner";
import { AgentTokenCreateDialog } from "@/components/ejad/ai/agent-token-create-dialog";
import { ConfirmDialog } from "@/components/ejad/confirm-dialog";
import { CopyButton } from "@/components/ejad/copy-button";
import { EmptyState } from "@/components/ejad/empty-state";
import { ErrorAlert, toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { PageHeader } from "@/components/ejad/page-header";
import { requestJson } from "@/components/ejad/request-json";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { type AgentToken, isExpiredAt } from "@/lib/ejad/ai/agent-tokens";
import {
  claudeDesktopConfig,
  genericMcpConfig,
} from "@/lib/ejad/ai/mcp-settings";

type Row = AgentToken & { workspaceName: string | null };

const QUERY_KEY = ["ejad-ai-tokens"];

export function AgentTokensView({ mcpUrl }: { mcpUrl: string }) {
  const { t, format } = useI18n();
  const queryClient = useQueryClient();
  const [revoking, setRevoking] = React.useState<Row | null>(null);

  const { data, error, isPending, refetch } = useQuery({
    queryKey: QUERY_KEY,
    queryFn: ({ signal }) =>
      requestJson<{ tokens: Row[] }>("/api/ejad/ai/tokens", { signal }),
  });
  const tokens = data?.tokens ?? [];
  const refresh = () => queryClient.invalidateQueries({ queryKey: QUERY_KEY });

  const revoke = useMutation({
    mutationFn: (id: string) =>
      requestJson(`/api/ejad/ai/tokens/${id}`, { method: "DELETE" }),
    onSuccess: () => {
      toast.success(t("aiTokens.revoked"));
      setRevoking(null);
      refresh();
    },
    onError: (err) => toastError(err),
  });

  const now = Date.now();

  return (
    <div className="grid grid-cols-1 gap-6">
      <PageHeader
        icon={Bot}
        title={t("page.aiTokens.title")}
        description={t("page.aiTokens.description")}
        actions={<AgentTokenCreateDialog onCreated={refresh} />}
      />

      {error ? (
        <ErrorAlert
          title={t("aiTokens.loadFailed")}
          error={error}
          onRetry={() => refetch()}
        />
      ) : isPending ? (
        <div className="grid gap-2">
          {["a", "b", "c"].map((key) => (
            <Skeleton key={key} className="h-10" />
          ))}
        </div>
      ) : tokens.length === 0 ? (
        <EmptyState
          icon={Bot}
          title={t("aiTokens.emptyTitle")}
          description={t("aiTokens.emptyHint")}
          action={<AgentTokenCreateDialog onCreated={refresh} />}
          className="rounded-xl border border-dashed"
        />
      ) : (
        <div className="overflow-x-auto rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>{t("common.name")}</TableHead>
                <TableHead>{t("aiTokens.workspace")}</TableHead>
                <TableHead>{t("aiTokens.scope")}</TableHead>
                <TableHead>{t("aiTokens.expires")}</TableHead>
                <TableHead>{t("aiTokens.lastUsed")}</TableHead>
                <TableHead className="text-end">
                  {t("common.actions")}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {tokens.map((token) => {
                const expired = isExpiredAt(token.expiresAt, now);
                return (
                  <TableRow key={token.id}>
                    <TableCell className="font-medium">{token.name}</TableCell>
                    <TableCell>
                      {token.workspaceName ?? t("aiTokens.unknownWorkspace")}
                    </TableCell>
                    <TableCell>
                      <Badge
                        variant={
                          token.scope === "commands" ? "default" : "secondary"
                        }
                      >
                        {t(`aiTokens.scope.${token.scope}`)}
                      </Badge>
                    </TableCell>
                    <TableCell>
                      {expired ? (
                        <Badge variant="destructive">
                          {t("aiTokens.expired")}
                        </Badge>
                      ) : (
                        format.date(token.expiresAt)
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground">
                      {token.lastUsedAt
                        ? format.relative(token.lastUsedAt)
                        : t("aiTokens.never")}
                    </TableCell>
                    <TableCell className="text-end">
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setRevoking(token)}
                      >
                        <Trash2 />
                        {t("aiTokens.revoke")}
                      </Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}

      <ConnectionSettings mcpUrl={mcpUrl} />

      <ConfirmDialog
        open={revoking !== null}
        title={t("aiTokens.revokeTitle", { name: revoking?.name ?? "" })}
        description={t("aiTokens.revokeDescription")}
        confirmLabel={t("aiTokens.revoke")}
        pendingLabel={t("aiTokens.revoking")}
        pending={revoke.isPending}
        onConfirm={() => revoking && revoke.mutate(revoking.id)}
        onCancel={() => setRevoking(null)}
      />
    </div>
  );
}

function ConnectionSettings({ mcpUrl }: { mcpUrl: string }) {
  const { t } = useI18n();
  const claude = claudeDesktopConfig(mcpUrl);
  const generic = genericMcpConfig(mcpUrl);
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("aiTokens.settingsTitle")}</CardTitle>
        <CardDescription>{t("aiTokens.settingsDescription")}</CardDescription>
      </CardHeader>
      <CardContent>
        <Tabs defaultValue="claude">
          <TabsList>
            <TabsTrigger value="claude">
              {t("aiTokens.claudeDesktop")}
            </TabsTrigger>
            <TabsTrigger value="generic">
              {t("aiTokens.genericClient")}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="claude" className="grid gap-2">
            <p className="text-sm text-muted-foreground">
              {t("aiTokens.claudeDesktopHint")}
            </p>
            <SettingsBlock text={claude} />
          </TabsContent>
          <TabsContent value="generic" className="grid gap-2">
            <p className="text-sm text-muted-foreground">
              {t("aiTokens.genericClientHint")}
            </p>
            <SettingsBlock text={generic} />
          </TabsContent>
        </Tabs>
      </CardContent>
    </Card>
  );
}

function SettingsBlock({ text }: { text: string }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 gap-2">
      <pre
        dir="ltr"
        className="overflow-x-auto rounded-md border bg-muted p-3 font-mono text-xs"
      >
        {text}
      </pre>
      <div>
        <CopyButton value={text} label={t("aiTokens.copySettings")} />
      </div>
    </div>
  );
}

"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { Plus, TriangleAlert } from "lucide-react";
import * as React from "react";
import { CopyButton } from "@/components/ejad/copy-button";
import { ErrorAlert, toastError } from "@/components/ejad/error-alert";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { useWorkspaceList } from "@/components/ejad/workspaces/use-workspace-list";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { WorkspaceRoleKey } from "@/lib/ejad/access";
import {
  AGENT_EXPIRY_DAYS,
  AGENT_TOKEN_NAME_MAX,
  type AgentExpiryDays,
  type AgentScope,
} from "@/lib/ejad/ai/agent-tokens";

type Created = { token: string; item: { id: string; name: string } };

/** Roles that may create read + commands tokens. */
const COMMAND_ROLES: (WorkspaceRoleKey | null)[] = ["admin", "operator"];

export function AgentTokenCreateDialog({
  onCreated,
}: {
  onCreated: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = React.useState(false);
  const [name, setName] = React.useState("");
  const [workspaceId, setWorkspaceId] = React.useState("");
  const [scope, setScope] = React.useState<AgentScope>("read");
  const [expiry, setExpiry] = React.useState<AgentExpiryDays>(30);
  const [submitted, setSubmitted] = React.useState(false);
  const [created, setCreated] = React.useState<Created | null>(null);

  const workspaceList = useWorkspaceList({ enabled: open });
  const { workspaces } = workspaceList;
  const ids = workspaces.map((w) => w.id).slice(0, 100);
  const { data: roles = {} } = useQuery({
    queryKey: ["ejad-workspace-roles", ids],
    enabled: open && ids.length > 0,
    queryFn: ({ signal }) =>
      requestJson<{ roles: Record<string, WorkspaceRoleKey | null> }>(
        `/api/ejad/access/workspaces?ids=${ids.join(",")}`,
        { signal },
      ).then((payload) => payload.roles),
  });
  const canCommand = workspaceId
    ? COMMAND_ROLES.includes(roles[workspaceId] ?? null) &&
      roles[workspaceId] !== null
    : false;

  // Falls back to read-only when the chosen workspace does not allow commands.
  React.useEffect(() => {
    if (!canCommand && scope === "commands") setScope("read");
  }, [canCommand, scope]);

  const create = useMutation({
    mutationFn: () =>
      requestJson<Created>("/api/ejad/ai/tokens", {
        method: "POST",
        body: { name: name.trim(), workspaceId, scope, expiryDays: expiry },
      }),
    onSuccess: (result) => {
      setCreated(result);
      onCreated();
    },
    onError: (error) => toastError(error),
  });

  function reset() {
    setName("");
    setWorkspaceId("");
    setScope("read");
    setExpiry(30);
    setSubmitted(false);
    setCreated(null);
    create.reset();
  }

  function onOpenChange(next: boolean) {
    setOpen(next);
    if (!next) reset();
  }

  const nameError =
    submitted && !name.trim() ? t("aiTokens.nameRequired") : null;
  const workspaceError =
    submitted && !workspaceId ? t("aiTokens.workspaceRequired") : null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogTrigger asChild>
        <Button>
          <Plus />
          {t("aiTokens.create")}
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        {created ? (
          <>
            <DialogHeader>
              <DialogTitle>{t("aiTokens.created")}</DialogTitle>
              <DialogDescription>{created.item.name}</DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 gap-2">
              <code
                dir="ltr"
                className="block break-all rounded-md border bg-muted px-3 py-2 font-mono text-sm select-all"
              >
                {created.token}
              </code>
              <div>
                <CopyButton
                  value={created.token}
                  label={t("aiTokens.copyToken")}
                />
              </div>
            </div>
            <Alert variant="destructive">
              <TriangleAlert />
              <AlertTitle>{t("devices.onceTitle")}</AlertTitle>
              <AlertDescription>{t("aiTokens.shownOnce")}</AlertDescription>
            </Alert>
            <DialogFooter>
              <Button type="button" onClick={() => onOpenChange(false)}>
                {t("aiTokens.copiedToken")}
              </Button>
            </DialogFooter>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{t("aiTokens.createTitle")}</DialogTitle>
              <DialogDescription>
                {t("aiTokens.createDescription")}
              </DialogDescription>
            </DialogHeader>
            <form
              className="grid grid-cols-1 gap-4"
              onSubmit={(event) => {
                event.preventDefault();
                setSubmitted(true);
                if (name.trim() && workspaceId) create.mutate();
              }}
            >
              <div className="grid gap-2">
                <Label htmlFor="agent-token-name">
                  {t("aiTokens.name")}
                  <span className="text-destructive"> *</span>
                </Label>
                <Input
                  id="agent-token-name"
                  value={name}
                  autoFocus
                  maxLength={AGENT_TOKEN_NAME_MAX}
                  placeholder={t("aiTokens.namePlaceholder")}
                  onChange={(event) => setName(event.target.value)}
                  aria-invalid={Boolean(nameError)}
                />
                {nameError ? (
                  <p className="text-sm text-destructive">{nameError}</p>
                ) : null}
              </div>
              <div className="grid gap-2">
                <Label>
                  {t("aiTokens.workspace")}
                  <span className="text-destructive"> *</span>
                </Label>
                {workspaceList.error ? (
                  <ErrorAlert
                    title={t("aiTokens.workspacesLoadFailed")}
                    error={workspaceList.error}
                    onRetry={() => workspaceList.refetch()}
                  />
                ) : !workspaceList.isPending && workspaces.length === 0 ? (
                  <p className="text-sm text-muted-foreground">
                    {t("aiTokens.noWorkspaces")}
                  </p>
                ) : null}
                <Select
                  value={workspaceId}
                  onValueChange={setWorkspaceId}
                  disabled={workspaces.length === 0}
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={t("aiTokens.workspace")}
                    aria-invalid={Boolean(workspaceError)}
                  >
                    <SelectValue
                      placeholder={t("aiTokens.workspacePlaceholder")}
                    />
                  </SelectTrigger>
                  <SelectContent>
                    {workspaces.map((workspace) => (
                      <SelectItem key={workspace.id} value={workspace.id}>
                        {workspace.name}
                        {roles[workspace.id]
                          ? ` · ${t(`role.${roles[workspace.id] as WorkspaceRoleKey}`)}`
                          : ""}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {workspaceError ? (
                  <p className="text-sm text-destructive">{workspaceError}</p>
                ) : null}
              </div>
              <fieldset className="grid gap-2">
                <legend className="mb-2 text-sm font-medium">
                  {t("aiTokens.scope")}
                </legend>
                {(["read", "commands"] as const).map((value) => {
                  const disabled = value === "commands" && !canCommand;
                  return (
                    <label
                      key={value}
                      className={`flex items-start gap-3 rounded-md border p-3 ${
                        disabled ? "opacity-60" : "cursor-pointer"
                      } ${scope === value ? "border-primary" : ""}`}
                    >
                      <input
                        type="radio"
                        name="agent-token-scope"
                        className="mt-1"
                        value={value}
                        checked={scope === value}
                        disabled={disabled}
                        onChange={() => setScope(value)}
                      />
                      <span className="grid gap-0.5">
                        <span className="text-sm font-medium">
                          {t(`aiTokens.scope.${value}`)}
                        </span>
                        <span className="text-xs text-muted-foreground">
                          {value === "read"
                            ? t("aiTokens.scopeReadHint")
                            : disabled && workspaceId
                              ? t("aiTokens.commandsNeedRole")
                              : t("aiTokens.scopeCommandsHint")}
                        </span>
                      </span>
                    </label>
                  );
                })}
              </fieldset>
              <div className="grid gap-2">
                <Label>
                  {t("aiTokens.expiry")}
                  <span className="text-destructive"> *</span>
                </Label>
                <Select
                  value={String(expiry)}
                  onValueChange={(value) =>
                    setExpiry(Number(value) as AgentExpiryDays)
                  }
                >
                  <SelectTrigger
                    className="w-full"
                    aria-label={t("aiTokens.expiry")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {AGENT_EXPIRY_DAYS.map((days) => (
                      <SelectItem key={days} value={String(days)}>
                        {t("aiTokens.expiryDays", { count: days })}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <DialogFooter>
                <Button
                  type="button"
                  variant="outline"
                  onClick={() => onOpenChange(false)}
                >
                  {t("common.cancel")}
                </Button>
                <Button type="submit" disabled={create.isPending}>
                  {create.isPending ? t("common.creating") : t("common.create")}
                </Button>
              </DialogFooter>
            </form>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

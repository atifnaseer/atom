"use client";

import { useQuery } from "@tanstack/react-query";
import {
  Info,
  Loader2,
  MessageSquarePlus,
  SendHorizontal,
  Sparkles,
  Square,
} from "lucide-react";
import Link from "next/link";
import * as React from "react";
import { useTenant } from "@/components/app-shell/tenant-provider";
import { AnswerText } from "@/components/ejad/ai/assistant/answer-text";
import { ApprovalCard } from "@/components/ejad/ai/assistant/approval-card";
import { AssistantViewBlock } from "@/components/ejad/ai/assistant/assistant-views";
import {
  type ChatItem,
  useAssistantChat,
} from "@/components/ejad/ai/assistant/use-assistant-chat";
import { useI18n } from "@/components/ejad/i18n-provider";
import { requestJson } from "@/components/ejad/request-json";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Textarea } from "@/components/ui/textarea";
import type { MessageKey } from "@/lib/ejad/i18n/messages";
import { GLOBAL_TENANT } from "@/lib/tenant/context";

export type AssistantStatus = {
  configured: boolean;
  enabled: boolean;
  workspace: { id: string; name: string } | null;
  role: "admin" | "operator" | "viewer" | null;
  canCommand: boolean;
  region: string | null;
};

export const ASSISTANT_STATUS_KEY = "ejad-ai-assistant";

/** Whether the assistant is available in the selected workspace. */
export function useAssistantStatus() {
  const { selection } = useTenant();
  const workspaceId = selection.id === GLOBAL_TENANT ? null : selection.id;
  const query = useQuery({
    queryKey: [ASSISTANT_STATUS_KEY, workspaceId],
    enabled: workspaceId !== null,
    retry: false,
    staleTime: 30_000,
    queryFn: ({ signal }) =>
      requestJson<AssistantStatus>("/api/ejad/ai/assistant", { signal }),
  });
  const status =
    query.data && query.data.workspace?.id === workspaceId ? query.data : null;
  return {
    workspaceId,
    status,
    available: Boolean(status?.configured && status.enabled),
  };
}

/** The AI button in the top bar; hidden when the assistant is off. */
export function AssistantButton() {
  const { t } = useI18n();
  const { available, status } = useAssistantStatus();
  const [open, setOpen] = React.useState(false);
  if (!available || !status) return null;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        onClick={() => setOpen(true)}
        aria-label={t("assistant.open")}
      >
        <Sparkles />
        <span className="hidden sm:inline">{t("assistant.open")}</span>
      </Button>
      <AssistantPanel open={open} onOpenChange={setOpen} status={status} />
    </>
  );
}

function toolLabel(name: string | null): MessageKey {
  const key = `assistant.tool.${name}`;
  return (
    [
      "list_workspaces",
      "list_devices",
      "get_device",
      "list_channels",
      "list_groups",
      "get_latest_values",
      "list_measurements",
      "list_connections",
      "query_messages",
      "list_silent_devices",
      "get_dashboard_list",
      "send_command",
    ].includes(name ?? "")
      ? key
      : "assistant.tool.other"
  ) as MessageKey;
}

function AssistantPanel({
  open,
  onOpenChange,
  status,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  status: AssistantStatus;
}) {
  const { t, locale } = useI18n();
  const workspace = status.workspace;
  const chat = useAssistantChat(workspace?.id ?? null);
  const [draft, setDraft] = React.useState("");
  const endRef = React.useRef<HTMLDivElement>(null);

  // Follow the answer as it streams.
  React.useEffect(() => {
    if (chat.items.length) endRef.current?.scrollIntoView({ block: "end" });
  }, [chat.items]);

  const submit = () => {
    if (!draft.trim() || chat.busy) return;
    void chat.send(draft);
    setDraft("");
  };

  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side={locale === "ar" ? "left" : "right"}
        className="gap-0 p-0 data-[side=left]:w-full data-[side=right]:w-full data-[side=left]:sm:max-w-md data-[side=right]:sm:max-w-md"
      >
        <SheetHeader className="gap-1 border-b p-4 pe-12">
          <SheetTitle className="flex items-center gap-2">
            <Sparkles className="size-4" />
            {t("assistant.title")}
          </SheetTitle>
          <SheetDescription>
            {t("assistant.workspace", { name: workspace?.name ?? "" })}
          </SheetDescription>
          <div className="flex gap-2 pt-1">
            <Button
              size="sm"
              variant="outline"
              onClick={chat.clear}
              disabled={chat.items.length === 0}
            >
              <MessageSquarePlus />
              {t("assistant.newChat")}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={t("assistant.info")}
                >
                  <Info />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" className="max-w-80">
                <DropdownMenuLabel>{t("assistant.info")}</DropdownMenuLabel>
                <p className="px-2 py-1 text-xs">
                  {t("assistant.infoModel", { region: status.region ?? "—" })}
                </p>
                <p className="px-2 py-1 text-xs text-muted-foreground">
                  {t("assistant.infoCheck")}
                </p>
                <p className="px-2 py-1 text-xs text-muted-foreground">
                  {t("assistant.infoHistory")}
                </p>
                <DropdownMenuSeparator />
                <DropdownMenuItem asChild>
                  <Link
                    href="/ai/approvals"
                    onClick={() => onOpenChange(false)}
                  >
                    {t("assistant.infoApprovals")}
                  </Link>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </SheetHeader>

        <div className="min-h-0 flex-1 overflow-y-auto p-4">
          {chat.items.length === 0 ? (
            <div className="grid gap-2 pt-8 text-center">
              <Sparkles className="mx-auto size-6 text-muted-foreground" />
              <p className="font-medium">{t("assistant.emptyTitle")}</p>
              <p className="text-sm text-muted-foreground">
                {t("assistant.emptyHint")}
              </p>
            </div>
          ) : (
            <div className="grid gap-4">
              {chat.items.map((item) => (
                <ChatEntry
                  key={item.id}
                  item={item}
                  status={status}
                  onCardState={chat.setCardState}
                />
              ))}
            </div>
          )}
          <div ref={endRef} />
        </div>

        <form
          className="flex items-end gap-2 border-t p-3"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <Textarea
            dir="auto"
            value={draft}
            maxLength={2000}
            rows={2}
            placeholder={t("assistant.placeholder")}
            className="max-h-40 min-h-10 resize-none"
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (
                event.key === "Enter" &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault();
                submit();
              }
            }}
          />
          {chat.busy ? (
            <Button
              type="button"
              size="icon"
              variant="outline"
              onClick={chat.stop}
              aria-label={t("assistant.stop")}
            >
              <Square />
            </Button>
          ) : (
            <Button
              type="submit"
              size="icon"
              disabled={!draft.trim()}
              aria-label={t("assistant.send")}
            >
              <SendHorizontal className="rtl:rotate-180" />
            </Button>
          )}
        </form>
      </SheetContent>
    </Sheet>
  );
}

function ChatEntry({
  item,
  status,
  onCardState,
}: {
  item: ChatItem;
  status: AssistantStatus;
  onCardState: ReturnType<typeof useAssistantChat>["setCardState"];
}) {
  const { t, locale, localize } = useI18n();
  if (item.role === "user")
    return (
      <div className="ms-8 grid justify-items-end">
        <div
          dir="auto"
          className="whitespace-pre-wrap rounded-lg bg-primary px-3 py-2 text-start text-primary-foreground"
        >
          {item.text}
        </div>
      </div>
    );

  const working = item.status === "streaming";
  // The server's own refusals are translated; anything else stays generic.
  const errorText = (error: string | null) => {
    if (!error) return t("assistant.failed");
    const text = localize(error);
    return locale === "en" || text !== error ? text : t("assistant.failed");
  };
  return (
    <div className="me-4 grid gap-2">
      {item.text ? <AnswerText text={item.text} /> : null}
      {working ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <Loader2 className="size-3 animate-spin" />
          {item.tool ? t(toolLabel(item.tool)) : t("assistant.thinking")}
        </p>
      ) : null}
      {item.views.map((view, index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: views arrive in order and never move
        <AssistantViewBlock key={index} view={view} />
      ))}
      {item.cards.map((card) => (
        <ApprovalCard
          key={card.confirmation.id}
          confirmation={card.confirmation}
          workspaceName={card.workspace.name}
          canApprove={status.canCommand}
          state={card.state}
          onState={(state) => onCardState(card.confirmation.id, state)}
        />
      ))}
      {item.notices
        .filter((notice) => notice !== "NO_DATA" || !item.text)
        .map((notice) => (
          <Alert key={notice}>
            <AlertDescription>
              {t(`assistant.notice.${notice}` as MessageKey)}
            </AlertDescription>
          </Alert>
        ))}
      {item.status === "error" ? (
        <Alert variant="destructive">
          <AlertDescription>{errorText(item.error)}</AlertDescription>
        </Alert>
      ) : null}
      {item.status === "stopped" ? (
        <p className="text-xs text-muted-foreground">
          {t("assistant.stopped")}
        </p>
      ) : null}
      {item.status === "done" && item.toolCalls > 0 ? (
        <p className="text-xs text-muted-foreground">
          {t("assistant.toolCalls", { count: item.toolCalls })}
        </p>
      ) : null}
    </div>
  );
}

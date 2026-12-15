"use client";

import * as React from "react";
import {
  type AssistantEvent,
  type AssistantNotice,
  type AssistantView,
  type ExplainRequest,
  MAX_HISTORY_TEXT,
  MAX_HISTORY_TURNS,
} from "@/lib/ejad/ai/assistant/types";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";

export type CardState = "pending" | "sent" | "declined" | "expired" | "failed";

export type ConfirmationCard = {
  confirmation: ConfirmationView;
  workspace: { id: string; name: string };
  state: CardState;
};

export type ChatItem =
  | { id: string; role: "user"; text: string }
  | {
      id: string;
      role: "assistant";
      text: string;
      status: "streaming" | "done" | "error" | "stopped";
      /** The tool running now (while streaming). */
      tool: string | null;
      toolCalls: number;
      views: AssistantView[];
      cards: ConfirmationCard[];
      notices: AssistantNotice[];
      /** Server error text (already in plain language), if any. */
      error: string | null;
    };

type AssistantItem = Extract<ChatItem, { role: "assistant" }>;

const STORAGE_PREFIX = "ejad-ai-chat:";

const asArray = <T>(value: unknown): T[] =>
  Array.isArray(value) ? (value as T[]) : [];

/**
 * Stored chat items, checked: anything that is not a list of items (an
 * older format, edited storage) is dropped instead of crashing the panel.
 */
export function restoreItems(raw: unknown): ChatItem[] {
  return asArray<Record<string, unknown>>(raw).flatMap((item): ChatItem[] => {
    if (!item || typeof item !== "object" || typeof item.id !== "string")
      return [];
    const text = typeof item.text === "string" ? item.text : "";
    if (item.role === "user") return [{ id: item.id, role: "user", text }];
    if (item.role !== "assistant") return [];
    const status = ["done", "error", "stopped"].includes(item.status as string)
      ? (item.status as "done" | "error" | "stopped")
      : // An answer cut off by a reload is finished as stopped.
        "stopped";
    return [
      {
        id: item.id,
        role: "assistant",
        text,
        status,
        tool: null,
        toolCalls: typeof item.toolCalls === "number" ? item.toolCalls : 0,
        views: asArray(item.views),
        cards: asArray<ConfirmationCard>(item.cards).filter(
          (card) => card && typeof card.confirmation?.id === "string",
        ),
        notices: asArray(item.notices),
        error: typeof item.error === "string" ? item.error : null,
      },
    ];
  });
}

function load(workspaceId: string | null): ChatItem[] {
  if (!workspaceId || typeof window === "undefined") return [];
  try {
    const raw = window.sessionStorage.getItem(STORAGE_PREFIX + workspaceId);
    return raw ? restoreItems(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function save(workspaceId: string | null, items: ChatItem[]) {
  if (!workspaceId) return;
  try {
    if (items.length === 0)
      window.sessionStorage.removeItem(STORAGE_PREFIX + workspaceId);
    else
      window.sessionStorage.setItem(
        STORAGE_PREFIX + workspaceId,
        JSON.stringify(items),
      );
  } catch {
    // Storage full or blocked: the chat still works for this page.
  }
}

/** Earlier turns as text only: the server never takes tool data from us. */
export function historyFor(items: ChatItem[]) {
  return items
    .filter((item) => item.text.trim())
    .filter((item) => item.role === "user" || item.status === "done")
    .map((item) => ({
      role: item.role,
      text: item.text.slice(0, MAX_HISTORY_TEXT),
    }))
    .slice(-MAX_HISTORY_TURNS * 2);
}

/** Applies one streamed event to the answer being built. */
export function applyEvent(item: AssistantItem, event: AssistantEvent) {
  switch (event.type) {
    case "tool":
      return { ...item, tool: event.name, toolCalls: item.toolCalls + 1 };
    case "text":
      return { ...item, text: item.text + event.delta, tool: null };
    case "text_reset":
      return { ...item, text: "" };
    case "view":
      return { ...item, views: [...item.views, event.view] };
    case "confirmation":
      return {
        ...item,
        cards: [
          ...item.cards.filter(
            (card) => card.confirmation.id !== event.confirmation.id,
          ),
          {
            confirmation: event.confirmation,
            workspace: event.workspace,
            state: "pending" as const,
          },
        ],
      };
    case "notice":
      return item.notices.includes(event.notice)
        ? item
        : { ...item, notices: [...item.notices, event.notice] };
    case "done":
      return {
        ...item,
        text: event.text,
        tool: null,
        toolCalls: event.toolCalls,
        status: "done" as const,
      };
    case "error":
      return {
        ...item,
        tool: null,
        status: "error" as const,
        error: event.message,
      };
  }
}

function newId() {
  return crypto.randomUUID();
}

export function useAssistantChat(workspaceId: string | null) {
  const [items, setItems] = React.useState<ChatItem[]>(() => load(workspaceId));
  const [busy, setBusy] = React.useState(false);
  const abortRef = React.useRef<AbortController | null>(null);
  const itemsRef = React.useRef(items);
  itemsRef.current = items;

  // Each workspace has its own chat.
  React.useEffect(() => {
    abortRef.current?.abort();
    setItems(load(workspaceId));
  }, [workspaceId]);

  React.useEffect(() => {
    if (!busy) save(workspaceId, items);
  }, [workspaceId, items, busy]);

  const update = React.useCallback(
    (id: string, change: (item: AssistantItem) => AssistantItem) =>
      setItems((current) =>
        current.map((item) =>
          item.id === id && item.role === "assistant" ? change(item) : item,
        ),
      ),
    [],
  );

  const send = React.useCallback(
    async (text: string, explain?: ExplainRequest) => {
      const question = text.trim();
      if (!question || busy) return;
      const history = historyFor(itemsRef.current);
      const answerId = newId();
      setItems((current) => [
        ...current,
        { id: newId(), role: "user", text: question },
        {
          id: answerId,
          role: "assistant",
          text: "",
          status: "streaming",
          tool: null,
          toolCalls: 0,
          views: [],
          cards: [],
          notices: [],
          error: null,
        },
      ]);
      setBusy(true);
      const controller = new AbortController();
      abortRef.current = controller;
      try {
        const response = await fetch("/api/ejad/ai/chat", {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            message: question,
            history,
            ...(explain ? { explain } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok || !response.body) {
          const payload = (await response.json().catch(() => null)) as {
            code?: string;
            message?: string;
          } | null;
          update(answerId, (item) =>
            payload?.code === "AI_BUDGET_EXHAUSTED"
              ? { ...item, status: "done", notices: ["BUDGET_EXHAUSTED"] }
              : {
                  ...item,
                  status: "error",
                  error: payload?.message ?? null,
                },
          );
          return;
        }
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split("\n");
          buffer = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            let event: AssistantEvent;
            try {
              event = JSON.parse(line) as AssistantEvent;
            } catch {
              continue;
            }
            update(answerId, (item) => applyEvent(item, event));
          }
        }
        update(answerId, (item) =>
          item.status === "streaming"
            ? {
                ...item,
                status: item.notices.length ? "done" : "error",
                tool: null,
              }
            : item,
        );
      } catch {
        update(answerId, (item) => ({
          ...item,
          tool: null,
          status: controller.signal.aborted ? "stopped" : "error",
        }));
      } finally {
        setBusy(false);
        abortRef.current = null;
      }
    },
    [busy, update],
  );

  const stop = React.useCallback(() => abortRef.current?.abort(), []);

  const clear = React.useCallback(() => {
    abortRef.current?.abort();
    setItems([]);
    save(workspaceId, []);
  }, [workspaceId]);

  const setCardState = React.useCallback(
    (confirmationId: string, state: CardState) =>
      setItems((current) =>
        current.map((item) =>
          item.role === "assistant" &&
          item.cards.some((c) => c.confirmation.id === confirmationId)
            ? {
                ...item,
                cards: item.cards.map((c) =>
                  c.confirmation.id === confirmationId ? { ...c, state } : c,
                ),
              }
            : item,
        ),
      ),
    [],
  );

  return { items, busy, send, stop, clear, setCardState };
}

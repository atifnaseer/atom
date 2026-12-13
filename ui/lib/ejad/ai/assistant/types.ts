// The in-app assistant's wire format, shared by the chat route and the
// browser panel. The route answers one question as NDJSON: one
// AssistantEvent per line.

import { z } from "zod";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";

/** Workspace attribute holding the "AI assistant enabled" switch. */
export const AI_ASSISTANT_ATTRIBUTE = "ai_assistant_enabled";

/** On unless an Admin turned it off (attribute set to false). */
export function assistantEnabled(
  attributes: Record<string, unknown> | null | undefined,
): boolean {
  return attributes?.[AI_ASSISTANT_ATTRIBUTE] !== false;
}

/** Longest question, and most earlier turns the browser may send. */
export const MAX_QUESTION_LENGTH = 2000;
export const MAX_HISTORY_TURNS = 12;
export const MAX_HISTORY_TEXT = 4000;

/**
 * One question. History is text only (what the user asked, what the
 * assistant answered): tool calls and results never come from the browser.
 */
export const chatRequestSchema = z
  .object({
    message: z.string().trim().min(1).max(MAX_QUESTION_LENGTH),
    history: z
      .array(
        z
          .object({
            role: z.enum(["user", "assistant"]),
            text: z.string().max(MAX_HISTORY_TEXT),
          })
          .strict(),
      )
      .max(MAX_HISTORY_TURNS * 2)
      .default([]),
  })
  .strict();

export type ChatRequestBody = z.input<typeof chatRequestSchema>;

/** Numbers from a tool, as the browser draws them under the answer. */
export type AssistantView =
  | {
      kind: "chart";
      channel: string | null;
      from: string;
      to: string;
      series: {
        name: string;
        unit: string | null;
        points: [number, number][];
      }[];
    }
  | {
      kind: "table";
      /** What the table lists, for its caption. */
      source: "latest" | "summary" | "silent" | "devices";
      channel: string | null;
      from: string | null;
      to: string | null;
      /** Column keys; the browser translates the headers. */
      columns: TableColumn[];
      rows: (string | number | boolean | null)[][];
      /** Rows left out of the table. */
      more: number;
    };

export type TableColumn =
  | "name"
  | "value"
  | "unit"
  | "time"
  | "device"
  | "count"
  | "min"
  | "max"
  | "avg"
  | "latest"
  | "status";

/** Why the assistant stopped early or refused, for a localized notice. */
export type AssistantNotice =
  | "COMMAND_FORBIDDEN"
  | "BUDGET_EXHAUSTED"
  | "TOOL_LIMIT"
  | "NO_DATA";

export type AssistantEvent =
  /** A tool started (its name only). */
  | { type: "tool"; name: string }
  /** More answer text. */
  | { type: "text"; delta: string }
  /** Drop the text streamed so far: the model went on to call tools. */
  | { type: "text_reset" }
  | { type: "view"; view: AssistantView }
  | {
      type: "confirmation";
      confirmation: ConfirmationView;
      workspace: { id: string; name: string };
    }
  | { type: "notice"; notice: AssistantNotice }
  /** The final answer text (replaces the streamed text). */
  | { type: "done"; text: string; toolCalls: number }
  | { type: "error"; code: string; message: string };

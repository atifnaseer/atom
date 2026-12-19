// The in-app assistant's wire format, shared by the chat route and the
// browser panel. The route answers one question as NDJSON: one
// AssistantEvent per line.

import { z } from "zod";
import type { DiagnosisCheck } from "@/lib/ejad/ai/tools/diagnose-tool";
import type { DraftChange } from "@/lib/ejad/ai/tools/drafts";
import type { ConfirmationView } from "@/lib/ejad/ai/tools/types";
import {
  LINE_MAX_SERIES,
  TIME_RANGES,
  type Widget,
} from "@/lib/ejad/dashboards";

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

/** Longest widget title passed to the model (as quoted data). */
export const MAX_EXPLAIN_TITLE = 120;

/**
 * "Explain this" (Phase AI-2): what the user pressed the button on. Only
 * ids and the widget's settings; the server reads the data itself, as the
 * user, with the same tools.
 */
export const explainSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("widget"),
      widget: z.enum(["line", "value", "gauge", "table"]),
      title: z.string().max(MAX_EXPLAIN_TITLE),
      channelId: z.guid(),
      /** Measurement names; empty for a table of every measurement. */
      names: z.array(z.string().min(1).max(100)).max(LINE_MAX_SERIES),
      range: z.enum(TIME_RANGES),
    })
    .strict(),
  z.object({ kind: z.literal("device"), deviceId: z.guid() }).strict(),
  /** "Diagnose" on the device page (Phase AI-3): runs diagnose_device. */
  z
    .object({ kind: z.literal("diagnose"), deviceId: z.guid() })
    .strict(),
]);

export type ExplainRequest = z.infer<typeof explainSchema>;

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
    /** Set by an "Explain this" button; `message` is then its label. */
    explain: explainSchema.optional(),
  })
  .strict();

export type ChatRequestBody = z.input<typeof chatRequestSchema>;

/** Numbers from a tool, as the browser draws them under the answer. */
export type AssistantView =
  | {
      /** diagnose_device's checklist (the browser words each code). */
      kind: "diagnosis";
      device: { id: string; name: string; status: string };
      checkedAt: string;
      checks: Omit<DiagnosisCheck, "cause" | "fix" | "action">[];
      canFix: boolean;
    }
  | {
      /** propose_dashboard's draft: preview, Create / Apply and Discard. */
      kind: "dashboard_draft";
      draftId: string;
      mode: "create" | "update";
      title: string;
      dashboard: { id: string; name: string } | null;
      layout: Widget[];
      channels: Record<string, string>;
      changes: DraftChange[];
      skipped: number;
      canSave: boolean;
      expiresAt: string;
    }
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
  | "NO_DATA"
  /** A dashboard was asked for, but no draft card could be shown. */
  | "NO_DRAFT";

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

// Runs one assistant question: the model, the tools (as the user, through
// runAiTool) and the browser events, with the per-question tool cap and the
// workspace's daily token budget. No I/O of its own: the route passes the
// provider, the tool runner and the event sink.

import {
  dropSaveButtonSentences,
  isDashboardRequest,
  mentionsSaveButton,
} from "@/lib/ejad/ai/assistant/intent";
import { presentToolResult } from "@/lib/ejad/ai/assistant/present";
import {
  stripThinking,
  ThinkingFilter,
  wrapToolResult,
} from "@/lib/ejad/ai/assistant/prompt";
import type { AssistantEvent } from "@/lib/ejad/ai/assistant/types";
import { ASSISTANT_MAX_TOOL_CALLS } from "@/lib/ejad/ai/config";
import type {
  ChatContent,
  ChatMessage,
  ChatProvider,
  ChatResponse,
  ChatTool,
} from "@/lib/ejad/ai/provider/types";
import { ProviderError } from "@/lib/ejad/ai/provider/types";
import type { ToolResult } from "@/lib/ejad/ai/tools/types";

/** Model turns per question: tool rounds plus the final answer. */
export const MAX_MODEL_TURNS = ASSISTANT_MAX_TOOL_CALLS + 2;
export const ANSWER_MAX_TOKENS = 1024;

export type ConversationDeps = {
  provider: ChatProvider;
  tools: ChatTool[];
  runTool: (name: string, input: unknown) => Promise<ToolResult>;
  emit: (event: AssistantEvent) => void;
  /** Tokens the workspace may still use today. */
  tokensLeft: () => number;
  /** Counts a model call's tokens against the budget. */
  spend: (tokens: number) => void;
  workspace: { id: string; name: string };
  /**
   * Read tools run before the model's first turn and handed to it as its
   * own calls (counted and audited like any other), so it starts from the
   * workspace's real channel and measurement names.
   */
  prefill?: { name: string; input: Record<string, unknown> }[];
  /** Also show the prefill results' tables and charts ("Explain this"). */
  prefillViews?: boolean;
  /**
   * Whether the user's own message asks for a dashboard (the route knows;
   * "Explain this" questions are built by the server). Default: judged
   * from the question.
   */
  dashboardRequest?: boolean;
  signal?: AbortSignal;
};

export type ConversationInput = {
  system: string;
  history: { role: "user" | "assistant"; text: string }[];
  question: string;
};

export type ConversationOutcome = {
  ok: boolean;
  errorCode: string | null;
  toolCalls: number;
  tokens: number;
};

/** Text-only history as provider messages, alternating, user first. */
export function historyMessages(
  history: ConversationInput["history"],
  question: string,
): ChatMessage[] {
  const messages: ChatMessage[] = [];
  for (const turn of history) {
    const text = turn.text.trim();
    if (!text) continue;
    const last = messages.at(-1);
    if (last?.role === turn.role) {
      // Merge repeats so the roles alternate, as the provider requires.
      const block = last.content[0];
      if (block?.type === "text") block.text += `\n\n${text}`;
    } else
      messages.push({ role: turn.role, content: [{ type: "text", text }] });
  }
  while (messages[0]?.role === "assistant") messages.shift();
  if (messages.at(-1)?.role === "user") messages.pop();
  messages.push({ role: "user", content: [{ type: "text", text: question }] });
  return messages;
}

function textOf(content: ChatContent[]): string {
  return content
    .filter(
      (b): b is Extract<ChatContent, { type: "text" }> => b.type === "text",
    )
    .map((b) => b.text)
    .join("");
}

/** The model may only propose a command: `confirm` never comes from it. */
function modelInput(name: string, input: unknown): unknown {
  if (name !== "send_command" || !input || typeof input !== "object")
    return input;
  const { confirm: _never, ...rest } = input as Record<string, unknown>;
  return rest;
}

/** Fix actions a successful diagnose_device result offers (server-built). */
function diagnosisFixes(
  name: string,
  result: ToolResult,
): { tool: string; input: Record<string, unknown> }[] {
  if (name !== "diagnose_device" || !result.ok) return [];
  const data = result.data as { fixes?: unknown } | null;
  if (!data || !Array.isArray(data.fixes)) return [];
  return data.fixes.filter(
    (f): f is { tool: string; input: Record<string, unknown> } =>
      !!f &&
      typeof f === "object" &&
      typeof (f as { tool?: unknown }).tool === "string" &&
      !!(f as { input?: unknown }).input,
  );
}

const DRAFT_NUDGE =
  "Your answer was not shown: this request is about a dashboard, and only propose_dashboard can show the user a draft with Create / Apply changes. Call propose_dashboard now for the request above (groups or devices for rooms and whole devices, widgets with exact names for specific widgets). Do not describe a dashboard in text.";

const DRAFT_FAILED_NOTE =
  "No draft was built and the app shows NO preview, so there is nothing to create or apply. Tell the user the draft could not be built and why (from this error), and what they can ask instead. Do not describe a dashboard and never mention Create or Apply.";

export async function runConversation(
  input: ConversationInput,
  deps: ConversationDeps,
): Promise<ConversationOutcome> {
  const messages = historyMessages(input.history, input.question);
  let toolCalls = 0;
  let tokens = 0;
  let proposed = false;
  const offered = new Set(deps.tools.map((tool) => tool.name));
  /**
   * A dashboard request must go through propose_dashboard: if the model
   * answers without calling it, that answer is dropped and the model is
   * made to call it (once). Without a draft card shown, the answer never
   * tells the user to click Create / Apply.
   */
  const draftWanted =
    offered.has("propose_dashboard") &&
    (deps.dashboardRequest ?? isDashboardRequest(input.question));
  let draftTried = false;
  let draftShown = false;
  let draftSavable = false;
  let nudged = false;
  let forceTool: string | null = null;
  const proposedFixes = new Set<string>();
  /**
   * The fixes a diagnosis offers become approval cards: the chat (never
   * the model) proposes them through the runner, which checks the role and
   * records a pending approval; the user decides on each card.
   */
  const proposeFixes = async (name: string, result: ToolResult) => {
    let cards = 0;
    for (const fix of diagnosisFixes(name, result)) {
      const fixResult = await deps.runTool(fix.tool, fix.input);
      if (
        !fixResult.ok &&
        fixResult.error.code === "CONFIRMATION_REQUIRED" &&
        fixResult.confirmation
      ) {
        cards += 1;
        if (proposedFixes.has(fixResult.confirmation.id)) continue;
        proposedFixes.add(fixResult.confirmation.id);
        deps.emit({
          type: "confirmation",
          confirmation: fixResult.confirmation,
          workspace: deps.workspace,
        });
      }
    }
    return cards;
  };
  const withFixNote = (forModel: unknown, cards: number) =>
    cards > 0 && forModel && typeof forModel === "object"
      ? {
          ...(forModel as Record<string, unknown>),
          fixCardsShown: cards,
          fixNote:
            "The app now shows the user one approval card per fix. Explain the problems and tell the user to approve the fixes they want; nothing changes until they approve.",
        }
      : forModel;
  const finish = (
    ok: boolean,
    errorCode: string | null,
  ): ConversationOutcome => ({ ok, errorCode, toolCalls, tokens });

  const prefill = (deps.prefill ?? []).slice(0, ASSISTANT_MAX_TOOL_CALLS);
  if (prefill.length > 0 && deps.tokensLeft() > 0) {
    const uses: ChatContent[] = [];
    const results: ChatContent[] = [];
    for (const [index, call] of prefill.entries()) {
      const id = `prefill_${index}`;
      toolCalls += 1;
      deps.emit({ type: "tool", name: call.name });
      const result = await deps.runTool(call.name, call.input);
      const presented = presentToolResult(call.name, result);
      if (deps.prefillViews)
        for (const view of presented.views) deps.emit({ type: "view", view });
      const cards = await proposeFixes(call.name, result);
      uses.push({ type: "tool_use", id, name: call.name, input: call.input });
      results.push({
        type: "tool_result",
        toolUseId: id,
        isError: !result.ok,
        content: wrapToolResult(withFixNote(presented.forModel, cards)),
      });
    }
    messages.push({ role: "assistant", content: uses });
    messages.push({ role: "user", content: results });
  }

  for (let turn = 0; turn < MAX_MODEL_TURNS; turn++) {
    if (deps.tokensLeft() <= 0) {
      deps.emit({ type: "notice", notice: "BUDGET_EXHAUSTED" });
      return finish(false, "BUDGET_EXHAUSTED");
    }
    const filter = new ThinkingFilter();
    let streamed = false;
    const onText = (delta: string) => {
      const visible = filter.push(delta);
      if (visible) {
        streamed = true;
        deps.emit({ type: "text", delta: visible });
      }
    };
    const request = {
      system: input.system,
      messages,
      tools: deps.tools,
      ...(forceTool ? { toolChoice: { name: forceTool } } : {}),
      maxTokens: ANSWER_MAX_TOKENS,
      temperature: 0,
      signal: deps.signal,
    };
    let response: ChatResponse;
    try {
      response = deps.provider.chatStream
        ? await deps.provider.chatStream(request, onText)
        : await deps.provider.chat(request);
    } catch (error) {
      const code =
        error instanceof ProviderError ? error.code : "PROVIDER_ERROR";
      deps.emit({
        type: "error",
        code,
        message:
          error instanceof ProviderError
            ? error.message
            : "The AI provider returned an error.",
      });
      return finish(false, code);
    }
    const used = response.usage.inputTokens + response.usage.outputTokens;
    tokens += used;
    deps.spend(used);
    const rest = filter.flush();
    if (rest) {
      streamed = true;
      deps.emit({ type: "text", delta: rest });
    }

    const uses = response.content.filter(
      (b): b is Extract<ChatContent, { type: "tool_use" }> =>
        b.type === "tool_use",
    );
    forceTool = null;
    if (uses.length === 0 || response.stopReason !== "tool_use") {
      let text = stripThinking(textOf(response.content));
      if (
        draftWanted &&
        !draftTried &&
        !nudged &&
        toolCalls < ASSISTANT_MAX_TOOL_CALLS &&
        response.stopReason !== "content_filtered"
      ) {
        nudged = true;
        if (streamed) deps.emit({ type: "text_reset" });
        if (text.trim())
          messages.push({
            role: "assistant",
            content: [{ type: "text", text }],
          });
        const last = messages.at(-1);
        if (last?.role === "user")
          last.content.push({ type: "text", text: DRAFT_NUDGE });
        else
          messages.push({
            role: "user",
            content: [{ type: "text", text: DRAFT_NUDGE }],
          });
        forceTool = "propose_dashboard";
        continue;
      }
      if (!draftShown && draftWanted)
        deps.emit({ type: "notice", notice: "NO_DRAFT" });
      // Create / Apply only where a card can be saved: not without a card,
      // and not for a Viewer (the card says they can't save).
      if (!(draftShown && draftSavable) && mentionsSaveButton(text))
        text = dropSaveButtonSentences(text);
      deps.emit({ type: "done", text, toolCalls });
      if (response.stopReason === "content_filtered")
        return finish(false, "CONTENT_FILTERED");
      return finish(true, null);
    }

    // The model goes on with tools: what it wrote so far is not the answer.
    if (streamed) deps.emit({ type: "text_reset" });
    messages.push({ role: "assistant", content: response.content });
    const results: ChatContent[] = [];
    let refused = 0;
    for (const use of uses) {
      if (toolCalls >= ASSISTANT_MAX_TOOL_CALLS) {
        refused += 1;
        results.push({
          type: "tool_result",
          toolUseId: use.id,
          isError: true,
          content: {
            error: {
              code: "TOOL_LIMIT",
              message: `The limit of ${ASSISTANT_MAX_TOOL_CALLS} tool calls for this question is reached. Answer with the data you already have, and say what is missing.`,
            },
          },
        });
        continue;
      }
      if (!offered.has(use.name)) {
        // Only the tools the model was given (fix proposals are the app's).
        results.push({
          type: "tool_result",
          toolUseId: use.id,
          isError: true,
          content: {
            error: {
              code: "UNKNOWN_TOOL",
              message:
                "There is no such tool. Use only the tools you were given.",
            },
          },
        });
        continue;
      }
      if (use.name === "send_command" && proposed) {
        results.push({
          type: "tool_result",
          toolUseId: use.id,
          isError: true,
          content: {
            error: {
              code: "ALREADY_PROPOSED",
              message:
                "A command is already waiting for the user's decision in this answer. Do not propose another.",
            },
          },
        });
        continue;
      }
      toolCalls += 1;
      deps.emit({ type: "tool", name: use.name });
      const result = await deps.runTool(
        use.name,
        modelInput(use.name, use.input),
      );
      let forModel: unknown;
      if (
        !result.ok &&
        result.error.code === "CONFIRMATION_REQUIRED" &&
        result.confirmation
      ) {
        proposed = true;
        deps.emit({
          type: "confirmation",
          confirmation: result.confirmation,
          workspace: deps.workspace,
        });
        forModel = {
          ok: false,
          error: {
            code: "CONFIRMATION_REQUIRED",
            message:
              "Nothing was sent. The app now shows the user a confirmation card with the device, channel and payload and Approve / Decline buttons. Tell the user to review it and choose; the command is sent only if they approve.",
          },
          summary: result.confirmation.summary,
        };
      } else {
        const presented = presentToolResult(use.name, result);
        for (const view of presented.views) deps.emit({ type: "view", view });
        if (use.name === "propose_dashboard") {
          draftTried = true;
          const card = presented.views.find(
            (v) => v.kind === "dashboard_draft",
          );
          if (card?.kind === "dashboard_draft") {
            draftShown = true;
            draftSavable ||= card.canSave;
          } else if (
            !result.ok &&
            presented.forModel &&
            typeof presented.forModel === "object"
          )
            presented.forModel = {
              ...(presented.forModel as Record<string, unknown>),
              note: DRAFT_FAILED_NOTE,
            };
        }
        if (presented.notice === "COMMAND_FORBIDDEN")
          deps.emit({ type: "notice", notice: "COMMAND_FORBIDDEN" });
        forModel = withFixNote(
          presented.forModel,
          await proposeFixes(use.name, result),
        );
      }
      results.push({
        type: "tool_result",
        toolUseId: use.id,
        isError: !result.ok,
        content: wrapToolResult(forModel),
      });
    }
    messages.push({ role: "user", content: results });
    // Every call this round was over the cap and the model still asks.
    if (refused === uses.length && refused > 0 && turn > 0) {
      const lastRefusal = messages.at(-3);
      if (
        lastRefusal?.role === "user" &&
        lastRefusal.content.every(
          (b) =>
            b.type === "tool_result" &&
            JSON.stringify(b.content).includes("TOOL_LIMIT"),
        )
      ) {
        deps.emit({ type: "notice", notice: "TOOL_LIMIT" });
        return finish(false, "TOOL_LIMIT");
      }
    }
  }
  deps.emit({ type: "notice", notice: "TOOL_LIMIT" });
  return finish(false, "TOOL_LIMIT");
}

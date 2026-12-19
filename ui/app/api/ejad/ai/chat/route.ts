import { getServerToken } from "@/lib/auth/session";
import {
  atomErrorResponse,
  fail,
  requireWorkspaceAbility,
} from "@/lib/ejad/access-server";
import { sharedTokenUsage, tokensLeft } from "@/lib/ejad/ai/assistant/budget";
import { runConversation } from "@/lib/ejad/ai/assistant/conversation";
import {
  deviceQuestion,
  explainPrefill,
  explainQuestion,
} from "@/lib/ejad/ai/assistant/explain";
import {
  deviceInQuestion,
  isDashboardRequest,
  isDeviceQuestion,
} from "@/lib/ejad/ai/assistant/intent";
import { systemPrompt } from "@/lib/ejad/ai/assistant/prompt";
import {
  ASSISTANT_DISABLED,
  ASSISTANT_NOT_CONFIGURED,
  assistantConfigured,
  BAD_QUESTION,
  BUDGET_EXHAUSTED,
  loadAssistantWorkspace,
} from "@/lib/ejad/ai/assistant/server";
import {
  type AssistantEvent,
  chatRequestSchema,
} from "@/lib/ejad/ai/assistant/types";
import { aiDailyTokenLimit } from "@/lib/ejad/ai/config";
import { type ChatProvider, getAiProvider } from "@/lib/ejad/ai/provider";
import { runAiTool, toolSpecs } from "@/lib/ejad/ai/tools";
import {
  ASSISTANT_QUESTION_TOOL,
  createAuditSink,
} from "@/lib/ejad/ai/tools/audit";
import { graphqlWithToken } from "@/lib/ejad/ai/tools/graphql";
import { DEVICES_QUERY, type Device } from "@/lib/ejad/devices";
import { getLocale } from "@/lib/ejad/i18n/server";

const QUESTION_TIMEOUT_MS = 120_000;

/**
 * One assistant question in the selected workspace. The server runs the
 * conversation: it calls the model and the AI tools with the signed-in
 * user's own Atom token (never the service token), and streams NDJSON
 * events back (see lib/ejad/ai/assistant/types.ts). The browser sends only
 * the question and earlier text turns. Audited: one `assistant_question`
 * row (tool calls, tokens, ok or error code; never the text) plus a row
 * per tool call.
 */
export async function POST(request: Request) {
  const guard = await requireWorkspaceAbility("view");
  if ("error" in guard) return guard.error;
  const token = await getServerToken();
  if (!token) return fail("missing authentication", 401);

  if (!assistantConfigured())
    return fail(ASSISTANT_NOT_CONFIGURED, 503, "AI_NOT_CONFIGURED");
  let workspace: Awaited<ReturnType<typeof loadAssistantWorkspace>>;
  try {
    workspace = await loadAssistantWorkspace(guard.workspaceId);
  } catch (error) {
    return atomErrorResponse(error);
  }
  if (!workspace) return fail("Select a workspace first.", 400);
  if (!workspace.enabled) return fail(ASSISTANT_DISABLED, 403, "AI_DISABLED");

  const parsed = chatRequestSchema.safeParse(
    await request.json().catch(() => null),
  );
  if (!parsed.success) return fail(BAD_QUESTION, 400, "BAD_REQUEST");
  // "Explain this": the server builds the question and reads the widget's or
  // device's data first; the browser's `message` is only the label it shows.
  const explain = parsed.data.explain;
  const startedAt = Date.now();
  const locale = await getLocale();
  // A typed question about one device ("Explain living-plug-01") reads
  // what the device's Explain button reads: its connections (who may
  // command it) and only its own readings.
  const askedDevice =
    !explain &&
    isDeviceQuestion(parsed.data.message) &&
    !isDashboardRequest(parsed.data.message)
      ? await graphqlWithToken(token)<{ entities: { items: Device[] } }>({
          query: DEVICES_QUERY,
          variables: { tenantId: guard.workspaceId, limit: 200, offset: 0 },
        })
          .then((r) => deviceInQuestion(parsed.data.message, r.entities.items))
          .catch(() => null)
      : null;
  const question = explain
    ? explainQuestion(explain, locale, startedAt)
    : askedDevice
      ? deviceQuestion(parsed.data.message, askedDevice, locale, startedAt)
      : parsed.data.message;
  const dashboardRequest =
    !explain && !askedDevice && isDashboardRequest(parsed.data.message);
  // A dashboard request also starts from the group names, so rooms and
  // areas ("the kitchen and utilities") go to propose_dashboard as groups.
  const prefill = explain
    ? explainPrefill(explain, startedAt)
    : askedDevice
      ? explainPrefill({ kind: "device", deviceId: askedDevice }, startedAt)
      : dashboardRequest
        ? [
            { name: "list_groups", input: {} },
            { name: "list_measurements", input: {} },
          ]
        : [{ name: "list_measurements", input: {} }];

  const usage = sharedTokenUsage();
  const limit = aiDailyTokenLimit();
  const left = () => tokensLeft(usage, limit, guard.workspaceId, Date.now());
  const audit = createAuditSink(graphqlWithToken(token));
  const auditQuestion = (
    ok: boolean,
    errorCode: string | null,
    toolCalls: number,
    tokens: number,
  ) =>
    audit({
      userId: guard.entityId,
      tool: ASSISTANT_QUESTION_TOOL,
      workspaceId: guard.workspaceId,
      targetIds: [],
      ok,
      errorCode,
      question: { toolCalls, tokens },
    }).catch(() => "none" as const);

  if (left() <= 0) {
    await auditQuestion(false, "BUDGET_EXHAUSTED", 0, 0);
    return fail(BUDGET_EXHAUSTED, 429, "AI_BUDGET_EXHAUSTED");
  }

  let provider: ChatProvider;
  try {
    provider = getAiProvider();
  } catch {
    return fail(ASSISTANT_NOT_CONFIGURED, 503, "AI_NOT_CONFIGURED");
  }

  const signal = AbortSignal.any([
    request.signal,
    AbortSignal.timeout(QUESTION_TIMEOUT_MS),
  ]);
  const encoder = new TextEncoder();
  const ws = { id: workspace.id, name: workspace.name };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (event: AssistantEvent) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`));
        } catch {
          // The browser went away; the conversation stops at its next call.
        }
      };
      let outcome = {
        ok: false,
        errorCode: "INTERNAL" as string | null,
        toolCalls: 0,
        tokens: 0,
      };
      try {
        outcome = await runConversation(
          {
            system: systemPrompt({
              workspace: ws,
              role: guard.access.role,
              now: new Date(),
            }),
            history: parsed.data.history,
            question,
          },
          {
            provider,
            tools: toolSpecs(),
            workspace: ws,
            prefill,
            dashboardRequest,
            prefillViews:
              explain?.kind === "widget" || explain?.kind === "diagnose",
            signal,
            emit,
            tokensLeft: left,
            spend: (tokens) => usage.add(guard.workspaceId, tokens, Date.now()),
            runTool: (name, input) =>
              runAiTool(name, input, {
                token,
                entityId: guard.entityId,
                workspaceId: guard.workspaceId,
                // The user's own session; Atom and the runner enforce the role.
                tokenScope: "write",
                presentation: true,
                lockWorkspace: true,
                signal,
              }),
          },
        );
      } catch {
        emit({
          type: "error",
          code: "INTERNAL",
          message: "The assistant failed unexpectedly.",
        });
      } finally {
        await auditQuestion(
          outcome.ok,
          outcome.errorCode,
          outcome.toolCalls,
          outcome.tokens,
        );
        try {
          controller.close();
        } catch {
          // Already closed by the browser.
        }
      }
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    },
  });
}

// Server-only entry to the AI tools layer: the tool list for the model and
// runAiTool, which runs a call as the user behind `ctx`.

import "server-only";
import { aiMaxToolRows } from "@/lib/ejad/ai/config";
import { createAuditSink } from "@/lib/ejad/ai/tools/audit";
import { sharedConfirmationStore } from "@/lib/ejad/ai/tools/confirmations";
import { sharedDraftStore } from "@/lib/ejad/ai/tools/drafts";
import { graphqlWithToken } from "@/lib/ejad/ai/tools/graphql";
import { runTool } from "@/lib/ejad/ai/tools/runner";
import type {
  ToolContext,
  ToolDeps,
  ToolResult,
} from "@/lib/ejad/ai/tools/types";
import { ejadStoreChannels, httpAdapterUrl } from "@/lib/ejad/messaging-config";
import { readChannelMessages } from "@/lib/ejad/reader-server";

export {
  AI_TOOLS,
  agentToolNames,
  toolSpecs,
} from "@/lib/ejad/ai/tools/runner";
export type {
  TokenScope,
  ToolContext,
  ToolResult,
  ToolSpec,
} from "@/lib/ejad/ai/tools/types";

/** The real dependencies for `ctx`: Atom, the reader and the audit log. */
export function createToolDeps(ctx: ToolContext): ToolDeps {
  const gql = graphqlWithToken(ctx.token, ctx.signal);
  return {
    gql,
    readMessages: (args) => readChannelMessages({ token: ctx.token, ...args }),
    audit: createAuditSink(graphqlWithToken(ctx.token)),
    now: () => Date.now(),
    maxRows: aiMaxToolRows(),
    httpUrl: httpAdapterUrl(),
    confirmations: sharedConfirmationStore(),
    drafts: sharedDraftStore(),
    storeStatus: () => ejadStoreChannels(ctx.signal),
  };
}

/** Runs one tool call as the user behind `ctx`. */
export function runAiTool(
  name: string,
  input: unknown,
  ctx: ToolContext,
): Promise<ToolResult> {
  return runTool(name, input, ctx, createToolDeps(ctx));
}

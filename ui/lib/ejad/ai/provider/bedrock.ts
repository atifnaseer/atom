// Amazon Bedrock through the Converse API (@aws-sdk/client-bedrock-runtime).
//
// Nothing here logs. Errors become ProviderError with the AWS error name
// and HTTP status only: AWS messages can quote the request (prompts, tool
// data), so they are never passed on.

import "server-only";
import {
  BedrockRuntimeClient,
  type ContentBlock,
  ConverseCommand,
  type ConverseCommandInput,
  type ConverseCommandOutput,
  type Message,
  type Tool,
} from "@aws-sdk/client-bedrock-runtime";
import {
  type ChatContent,
  type ChatProvider,
  type ChatRequest,
  type ChatResponse,
  ProviderError,
  type StopReason,
} from "@/lib/ejad/ai/provider/types";

export type BedrockConfig = {
  region: string;
  modelId: string;
  endpoint?: string;
  credentials?: {
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
  };
};

/** The one call the adapter makes; tests replace it. */
export type ConverseSend = (
  input: ConverseCommandInput,
  options: { abortSignal?: AbortSignal },
) => Promise<ConverseCommandOutput>;

export const DEFAULT_MAX_TOKENS = 1024;

export function createBedrockSend(config: BedrockConfig): ConverseSend {
  const client = new BedrockRuntimeClient({
    region: config.region,
    ...(config.endpoint ? { endpoint: config.endpoint } : {}),
    ...(config.credentials ? { credentials: config.credentials } : {}),
  });
  return (input, options) =>
    client.send(new ConverseCommand(input), {
      abortSignal: options.abortSignal,
    });
}

/** Bedrock's tool result content must be a JSON object. */
function asDocument(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { result: value ?? null };
}

export function toBedrockContent(block: ChatContent): ContentBlock {
  switch (block.type) {
    case "text":
      return { text: block.text };
    case "tool_use":
      return {
        toolUse: {
          toolUseId: block.id,
          name: block.name,
          input: asDocument(block.input) as never,
        },
      };
    case "tool_result":
      return {
        toolResult: {
          toolUseId: block.toolUseId,
          content: [{ json: asDocument(block.content) as never }],
          status: block.isError ? "error" : "success",
        },
      };
  }
}

export function fromBedrockContent(block: ContentBlock): ChatContent | null {
  if (typeof block.text === "string") return { type: "text", text: block.text };
  if (block.toolUse?.toolUseId && block.toolUse.name)
    return {
      type: "tool_use",
      id: block.toolUse.toolUseId,
      name: block.toolUse.name,
      input: block.toolUse.input ?? {},
    };
  // Reasoning, images, citations and the like are not used by Ejad.
  return null;
}

export function toConverseInput(
  modelId: string,
  request: ChatRequest,
): ConverseCommandInput {
  const messages: Message[] = request.messages.map((m) => ({
    role: m.role,
    content: m.content.map(toBedrockContent),
  }));
  const tools: Tool[] = (request.tools ?? []).map((tool) => ({
    toolSpec: {
      name: tool.name,
      description: tool.description,
      inputSchema: { json: tool.inputSchema as never },
    },
  }));
  return {
    modelId,
    messages,
    ...(request.system ? { system: [{ text: request.system }] } : {}),
    ...(tools.length > 0 ? { toolConfig: { tools } } : {}),
    inferenceConfig: {
      maxTokens: request.maxTokens ?? DEFAULT_MAX_TOKENS,
      ...(request.temperature !== undefined
        ? { temperature: request.temperature }
        : {}),
    },
  };
}

const STOP_REASONS: Record<string, StopReason> = {
  end_turn: "end_turn",
  tool_use: "tool_use",
  max_tokens: "max_tokens",
  stop_sequence: "stop_sequence",
  content_filtered: "content_filtered",
  guardrail_intervened: "content_filtered",
};

const ERROR_MESSAGES: Record<string, string> = {
  ACCESS_DENIED: "The AI provider refused the credentials or model access.",
  UNRECOGNIZED_CLIENT: "The AI provider did not recognise the credentials.",
  THROTTLING: "The AI provider is rate limiting requests; try again shortly.",
  SERVICE_QUOTA_EXCEEDED: "The AI provider quota is used up.",
  VALIDATION: "The AI provider rejected the request.",
  RESOURCE_NOT_FOUND: "The configured AI model was not found in this region.",
  MODEL_TIMEOUT: "The AI model did not answer in time.",
  MODEL_NOT_READY: "The AI model is not ready yet.",
  SERVICE_UNAVAILABLE: "The AI provider is unavailable.",
  INTERNAL_SERVER: "The AI provider had an internal error.",
  ABORTED: "The AI request was cancelled.",
  UNREACHABLE: "The AI provider could not be reached.",
};

/** AWS error → ProviderError, keeping only the error name and status. */
export function toProviderError(error: unknown): ProviderError {
  if (error instanceof ProviderError) return error;
  const err = error as {
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  } | null;
  const name = typeof err?.name === "string" ? err.name : "";
  const status =
    typeof err?.$metadata?.httpStatusCode === "number"
      ? err.$metadata.httpStatusCode
      : null;
  let code: string;
  if (name === "AbortError") code = "ABORTED";
  else if (/^[A-Za-z]+(Exception|Error)$/.test(name) && status !== null)
    code = name
      .replace(/(Exception|Error)$/, "")
      .replace(/([a-z])([A-Z])/g, "$1_$2")
      .toUpperCase();
  else code = status === null ? "UNREACHABLE" : "PROVIDER_ERROR";
  return new ProviderError(
    code,
    ERROR_MESSAGES[code] ?? "The AI provider returned an error.",
    status,
  );
}

export class BedrockProvider implements ChatProvider {
  readonly id = "bedrock";
  readonly modelId: string;
  readonly region: string;
  private readonly send: ConverseSend;

  constructor(config: BedrockConfig, send?: ConverseSend) {
    this.modelId = config.modelId;
    this.region = config.region;
    this.send = send ?? createBedrockSend(config);
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const started = performance.now();
    let output: ConverseCommandOutput;
    try {
      output = await this.send(toConverseInput(this.modelId, request), {
        abortSignal: request.signal,
      });
    } catch (error) {
      throw toProviderError(error);
    }
    const latencyMs = Math.round(performance.now() - started);
    const content = (output.output?.message?.content ?? [])
      .map(fromBedrockContent)
      .filter((block): block is ChatContent => block !== null);
    return {
      content,
      stopReason: STOP_REASONS[output.stopReason ?? ""] ?? "other",
      usage: {
        inputTokens: output.usage?.inputTokens ?? 0,
        outputTokens: output.usage?.outputTokens ?? 0,
      },
      latencyMs,
    };
  }
}

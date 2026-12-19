// The AI provider interface: one chat turn with tool use. Implementations
// translate to their API (Bedrock Converse today); the rest of Ejad only
// sees these types.

export type ChatContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | {
      type: "tool_result";
      toolUseId: string;
      /** JSON result handed back to the model. */
      content: unknown;
      isError?: boolean;
    };

export type ChatMessage = {
  role: "user" | "assistant";
  content: ChatContent[];
};

export type ChatTool = {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
};

export type ChatRequest = {
  system?: string;
  messages: ChatMessage[];
  tools?: ChatTool[];
  /** Makes the model call this tool on this turn. */
  toolChoice?: { name: string };
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
};

export type StopReason =
  | "end_turn"
  | "tool_use"
  | "max_tokens"
  | "stop_sequence"
  | "content_filtered"
  | "other";

export type ChatResponse = {
  content: ChatContent[];
  stopReason: StopReason;
  usage: { inputTokens: number; outputTokens: number };
  latencyMs: number;
};

export interface ChatProvider {
  /** Provider key, e.g. "bedrock". */
  readonly id: string;
  readonly modelId: string;
  readonly region: string | null;
  chat(request: ChatRequest): Promise<ChatResponse>;
  /**
   * The same turn, streamed: `onText` gets each piece of text as it
   * arrives; the result is the whole turn, as chat() returns it.
   */
  chatStream?(
    request: ChatRequest,
    onText: (delta: string) => void,
  ): Promise<ChatResponse>;
}

/**
 * A provider failure safe to show or log: a short code and HTTP status, no
 * request content, no credentials, no upstream message text.
 */
export class ProviderError extends Error {
  code: string;
  status: number | null;
  constructor(code: string, message: string, status: number | null = null) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
    this.status = status;
  }
}

export class ProviderConfigError extends ProviderError {
  constructor(message: string) {
    super("NOT_CONFIGURED", message);
    this.name = "ProviderConfigError";
  }
}

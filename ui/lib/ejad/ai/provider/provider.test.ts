import { describe, expect, it, vi } from "vitest";
import {
  bedrockConfig,
  getAiProvider,
  ProviderConfigError,
  ProviderError,
} from "@/lib/ejad/ai/provider";
import {
  BedrockProvider,
  type ConverseSend,
  toConverseInput,
  toProviderError,
} from "@/lib/ejad/ai/provider/bedrock";

const ENV = {
  AI_PROVIDER: "bedrock",
  AWS_REGION: "us-east-1",
  BEDROCK_MODEL_ID: "us.anthropic.claude-sonnet-5-5-v1:0",
  AWS_ACCESS_KEY_ID: "AKIAABCDEFGHIJKLMNOP",
  AWS_SECRET_ACCESS_KEY: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
} as unknown as NodeJS.ProcessEnv;

describe("config", () => {
  it("reads Bedrock settings", () => {
    expect(bedrockConfig(ENV)).toEqual({
      region: "us-east-1",
      modelId: "us.anthropic.claude-sonnet-5-5-v1:0",
      credentials: {
        accessKeyId: "AKIAABCDEFGHIJKLMNOP",
        secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      },
    });
    expect(
      bedrockConfig({
        ...ENV,
        AWS_ACCESS_KEY_ID: "",
        AWS_SECRET_ACCESS_KEY: "",
        BEDROCK_ENDPOINT_URL:
          "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com",
      }),
    ).toEqual({
      region: "us-east-1",
      modelId: "us.anthropic.claude-sonnet-5-5-v1:0",
      endpoint: "https://vpce-1.bedrock-runtime.us-east-1.vpce.amazonaws.com",
    });
  });

  it.each([
    [{ AI_PROVIDER: "" }, "AI_PROVIDER is not set."],
    [{ AI_PROVIDER: "openai" }, "AI_PROVIDER must be one of: bedrock."],
    [{ AWS_REGION: "" }, "AWS_REGION is not set."],
    [{ AWS_REGION: "mars" }, "AWS_REGION is not a valid region."],
    [{ BEDROCK_MODEL_ID: "" }, "BEDROCK_MODEL_ID is not set."],
    [
      { BEDROCK_ENDPOINT_URL: "not a url" },
      "BEDROCK_ENDPOINT_URL is not a URL.",
    ],
    [
      { AWS_SECRET_ACCESS_KEY: "" },
      "Set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or neither.",
    ],
  ])("%o → %s", (over, message) => {
    const env = { ...ENV, ...over } as NodeJS.ProcessEnv;
    let error: unknown;
    try {
      getAiProvider(env);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ProviderConfigError);
    expect((error as Error).message).toBe(message);
    // Config errors never echo a credential.
    expect(JSON.stringify((error as Error).message)).not.toContain(
      "wJalrXUtnFEMI",
    );
  });

  it("builds the Bedrock provider", () => {
    const provider = getAiProvider(ENV);
    expect(provider.id).toBe("bedrock");
    expect(provider.modelId).toBe(ENV.BEDROCK_MODEL_ID);
    expect(provider.region).toBe("us-east-1");
  });
});

describe("toConverseInput", () => {
  it("forces a tool only when it is one of the request's tools", () => {
    const tools = [
      { name: "propose_dashboard", description: "d", inputSchema: {} },
    ];
    const messages = [
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "x" }],
      },
    ];
    expect(
      toConverseInput("m1", {
        messages,
        tools,
        toolChoice: { name: "propose_dashboard" },
      }).toolConfig?.toolChoice,
    ).toEqual({ tool: { name: "propose_dashboard" } });
    expect(
      toConverseInput("m1", {
        messages,
        tools,
        toolChoice: { name: "send_command" },
      }).toolConfig?.toolChoice,
    ).toBeUndefined();
  });

  it("maps system, messages, tool use, tool results and tools", () => {
    expect(
      toConverseInput("m1", {
        system: "You help with IoT.",
        maxTokens: 500,
        temperature: 0.2,
        tools: [
          {
            name: "list_devices",
            description: "Lists devices.",
            inputSchema: { type: "object", properties: {} },
          },
        ],
        messages: [
          { role: "user", content: [{ type: "text", text: "Which devices?" }] },
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "t1", name: "list_devices", input: {} },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolUseId: "t1", content: [1, 2] },
              {
                type: "tool_result",
                toolUseId: "t2",
                content: { code: "FORBIDDEN" },
                isError: true,
              },
            ],
          },
        ],
      }),
    ).toEqual({
      modelId: "m1",
      system: [{ text: "You help with IoT." }],
      inferenceConfig: { maxTokens: 500, temperature: 0.2 },
      toolConfig: {
        tools: [
          {
            toolSpec: {
              name: "list_devices",
              description: "Lists devices.",
              inputSchema: { json: { type: "object", properties: {} } },
            },
          },
        ],
      },
      messages: [
        { role: "user", content: [{ text: "Which devices?" }] },
        {
          role: "assistant",
          content: [
            { toolUse: { toolUseId: "t1", name: "list_devices", input: {} } },
          ],
        },
        {
          role: "user",
          content: [
            {
              toolResult: {
                toolUseId: "t1",
                content: [{ json: { result: [1, 2] } }],
                status: "success",
              },
            },
            {
              toolResult: {
                toolUseId: "t2",
                content: [{ json: { code: "FORBIDDEN" } }],
                status: "error",
              },
            },
          ],
        },
      ],
    });
  });
});

describe("BedrockProvider.chat", () => {
  it("returns text, tool use, stop reason, usage and latency", async () => {
    const send = vi.fn<ConverseSend>().mockResolvedValue({
      output: {
        message: {
          role: "assistant",
          content: [
            { text: "Checking." },
            {
              toolUse: {
                toolUseId: "t9",
                name: "get_device",
                input: { device: "pump-1" },
              },
            },
            { reasoningContent: { reasoningText: { text: "hidden" } } },
          ],
        },
      },
      stopReason: "tool_use",
      usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 },
      metrics: { latencyMs: 10 },
      $metadata: {},
    } as never);
    const provider = new BedrockProvider(
      { region: "us-east-1", modelId: "m1" },
      send,
    );
    const signal = new AbortController().signal;
    const response = await provider.chat({
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      signal,
    });
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: "m1" }),
      { abortSignal: signal },
    );
    expect(response.content).toEqual([
      { type: "text", text: "Checking." },
      {
        type: "tool_use",
        id: "t9",
        name: "get_device",
        input: { device: "pump-1" },
      },
    ]);
    expect(response.stopReason).toBe("tool_use");
    expect(response.usage).toEqual({ inputTokens: 120, outputTokens: 30 });
    expect(response.latencyMs).toBeGreaterThanOrEqual(0);
  });

  it("turns AWS errors into codes without upstream text", async () => {
    const awsError = Object.assign(
      new Error(
        "Malformed input request: messages.0.content 'secret prompt with data' AKIAABCDEFGHIJKLMNOP",
      ),
      { name: "ValidationException", $metadata: { httpStatusCode: 400 } },
    );
    const provider = new BedrockProvider(
      { region: "us-east-1", modelId: "m1" },
      vi.fn<ConverseSend>().mockRejectedValue(awsError),
    );
    const error = await provider
      .chat({
        messages: [
          {
            role: "user",
            content: [{ type: "text", text: "secret prompt with data" }],
          },
        ],
      })
      .catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.code).toBe("VALIDATION");
    expect(error.status).toBe(400);
    expect(error.message).toBe("The AI provider rejected the request.");
    expect(JSON.stringify({ m: error.message, c: error.code })).not.toMatch(
      /secret prompt|AKIA/,
    );
  });

  it.each([
    ["AccessDeniedException", 403, "ACCESS_DENIED"],
    ["ThrottlingException", 429, "THROTTLING"],
    ["ResourceNotFoundException", 404, "RESOURCE_NOT_FOUND"],
    ["ModelTimeoutException", 408, "MODEL_TIMEOUT"],
    ["AbortError", undefined, "ABORTED"],
    ["TypeError", undefined, "UNREACHABLE"],
  ])("%s → %s", (name, status, code) => {
    const error = toProviderError(
      Object.assign(new Error("x"), {
        name,
        ...(status ? { $metadata: { httpStatusCode: status } } : {}),
      }),
    );
    expect(error.code).toBe(code);
  });
});

describe("BedrockProvider.chatStream", () => {
  async function* events(list: unknown[]) {
    for (const e of list) yield e as never;
  }
  const CONFIG = { region: "us-west-2", modelId: "us.amazon.nova-lite-v1:0" };

  it("streams text and collects tool calls and usage", async () => {
    const streamSend = vi.fn(async () =>
      events([
        { messageStart: { role: "assistant" } },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "Let me " },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 0,
            delta: { text: "check." },
          },
        },
        {
          contentBlockStart: {
            contentBlockIndex: 1,
            start: { toolUse: { toolUseId: "t1", name: "list_devices" } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 1,
            delta: { toolUse: { input: '{"sta' } },
          },
        },
        {
          contentBlockDelta: {
            contentBlockIndex: 1,
            delta: { toolUse: { input: 'tus":"active"}' } },
          },
        },
        { contentBlockStop: { contentBlockIndex: 1 } },
        { messageStop: { stopReason: "tool_use" } },
        { metadata: { usage: { inputTokens: 50, outputTokens: 7 } } },
      ]),
    );
    const provider = new BedrockProvider(CONFIG, vi.fn(), streamSend);
    const pieces: string[] = [];
    const response = await provider.chatStream(
      { messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] },
      (piece) => pieces.push(piece),
    );
    expect(pieces).toEqual(["Let me ", "check."]);
    expect(response.content).toEqual([
      { type: "text", text: "Let me check." },
      {
        type: "tool_use",
        id: "t1",
        name: "list_devices",
        input: { status: "active" },
      },
    ]);
    expect(response.stopReason).toBe("tool_use");
    expect(response.usage).toEqual({ inputTokens: 50, outputTokens: 7 });
  });

  it("turns stream errors into provider errors without upstream text", async () => {
    const provider = new BedrockProvider(
      CONFIG,
      vi.fn(),
      vi.fn(async () =>
        events([{ throttlingException: { message: "prompt text here" } }]),
      ),
    );
    const error = await provider
      .chatStream({ messages: [] }, () => {})
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).code).toBe("THROTTLING");
    expect((error as ProviderError).message).not.toContain("prompt");
  });
});

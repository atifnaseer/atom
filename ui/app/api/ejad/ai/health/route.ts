import { NextResponse } from "next/server";
import { AI_HEALTH_DENIED } from "@/lib/ejad/access";
import { requirePlatformAdmin } from "@/lib/ejad/access-server";
import {
  getAiProvider,
  ProviderConfigError,
  ProviderError,
} from "@/lib/ejad/ai/provider";

/** One short prompt; only whether it answered is reported, never the text. */
const HEALTH_PROMPT = "Reply with the single word OK.";
const HEALTH_TIMEOUT_MS = 20_000;

/**
 * Platform admins only: checks the AI provider with one short prompt and
 * reports the provider, model id, region and latency. The answer text, the
 * prompt and the credentials are never returned or logged.
 */
export async function GET() {
  const guard = await requirePlatformAdmin(AI_HEALTH_DENIED);
  if ("error" in guard) return guard.error;

  let provider: ReturnType<typeof getAiProvider>;
  try {
    provider = getAiProvider();
  } catch (error) {
    if (error instanceof ProviderConfigError)
      return NextResponse.json(
        { ok: false, code: error.code, message: error.message },
        { status: 503 },
      );
    throw error;
  }

  const about = {
    provider: provider.id,
    modelId: provider.modelId,
    region: provider.region,
  };
  const started = performance.now();
  try {
    const response = await provider.chat({
      messages: [
        { role: "user", content: [{ type: "text", text: HEALTH_PROMPT }] },
      ],
      maxTokens: 16,
      temperature: 0,
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    return NextResponse.json({
      ok: true,
      ...about,
      latencyMs: response.latencyMs,
      answered: response.content.some(
        (block) => block.type === "text" && block.text.trim().length > 0,
      ),
      stopReason: response.stopReason,
    });
  } catch (error) {
    if (error instanceof ProviderError)
      return NextResponse.json(
        {
          ok: false,
          ...about,
          latencyMs: Math.round(performance.now() - started),
          code: error.code,
          upstreamStatus: error.status,
          message: error.message,
        },
        { status: 502 },
      );
    throw error;
  }
}

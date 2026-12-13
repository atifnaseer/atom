// Server-only: the configured AI provider, from the environment.
//
//   AI_PROVIDER            bedrock (unset = AI off)
//   AWS_REGION             e.g. us-east-1
//   AWS_ACCESS_KEY_ID      } optional; without them the AWS default chain
//   AWS_SECRET_ACCESS_KEY  } (instance or task role, profile) is used
//   BEDROCK_MODEL_ID       model or inference profile id
//   BEDROCK_ENDPOINT_URL   optional, e.g. a VPC endpoint
//
// Credentials are passed to the AWS client only: never logged, never in
// errors, never returned by any route.

import "server-only";
import {
  type BedrockConfig,
  BedrockProvider,
  type ConverseSend,
  type ConverseStreamSend,
} from "@/lib/ejad/ai/provider/bedrock";
import {
  type ChatProvider,
  ProviderConfigError,
} from "@/lib/ejad/ai/provider/types";

export * from "@/lib/ejad/ai/provider/types";

export const AI_PROVIDERS = ["bedrock"] as const;

function value(env: NodeJS.ProcessEnv, name: string) {
  const v = env[name]?.trim();
  return v ? v : undefined;
}

export function aiEnabled(env: NodeJS.ProcessEnv = process.env) {
  return Boolean(value(env, "AI_PROVIDER"));
}

/** Bedrock settings from the environment; throws ProviderConfigError. */
export function bedrockConfig(
  env: NodeJS.ProcessEnv = process.env,
): BedrockConfig {
  const region = value(env, "AWS_REGION");
  const modelId = value(env, "BEDROCK_MODEL_ID");
  if (!region) throw new ProviderConfigError("AWS_REGION is not set.");
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(region))
    throw new ProviderConfigError("AWS_REGION is not a valid region.");
  if (!modelId) throw new ProviderConfigError("BEDROCK_MODEL_ID is not set.");
  const endpoint = value(env, "BEDROCK_ENDPOINT_URL");
  if (endpoint) {
    let url: URL;
    try {
      url = new URL(endpoint);
    } catch {
      throw new ProviderConfigError("BEDROCK_ENDPOINT_URL is not a URL.");
    }
    if (url.protocol !== "https:" && url.protocol !== "http:")
      throw new ProviderConfigError("BEDROCK_ENDPOINT_URL must be http(s).");
  }
  const accessKeyId = value(env, "AWS_ACCESS_KEY_ID");
  const secretAccessKey = value(env, "AWS_SECRET_ACCESS_KEY");
  if (Boolean(accessKeyId) !== Boolean(secretAccessKey))
    throw new ProviderConfigError(
      "Set both AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, or neither.",
    );
  const sessionToken = value(env, "AWS_SESSION_TOKEN");
  return {
    region,
    modelId,
    ...(endpoint ? { endpoint } : {}),
    ...(accessKeyId && secretAccessKey
      ? {
          credentials: {
            accessKeyId,
            secretAccessKey,
            ...(sessionToken ? { sessionToken } : {}),
          },
        }
      : {}),
  };
}

/** The provider AI_PROVIDER names; throws ProviderConfigError. */
export function getAiProvider(
  env: NodeJS.ProcessEnv = process.env,
  overrides: {
    bedrockSend?: ConverseSend;
    bedrockStreamSend?: ConverseStreamSend;
  } = {},
): ChatProvider {
  const provider = value(env, "AI_PROVIDER")?.toLowerCase();
  if (!provider) throw new ProviderConfigError("AI_PROVIDER is not set.");
  switch (provider) {
    case "bedrock":
      return new BedrockProvider(
        bedrockConfig(env),
        overrides.bedrockSend,
        overrides.bedrockStreamSend,
      );
    default:
      throw new ProviderConfigError(
        `AI_PROVIDER must be one of: ${AI_PROVIDERS.join(", ")}.`,
      );
  }
}

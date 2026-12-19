// Server-side: where the Magistrala messaging services live. Read in route
// handlers and server components only; the browser never calls these.

import type { MessagingEndpoints } from "@/lib/ejad/messages";

/** Message reader base URL (GET /{workspace}/channels/{channel}/messages). */
export function readerUrl(): string {
  return (process.env.MG_READER_URL ?? "http://localhost:9011").replace(
    /\/+$/,
    "",
  );
}

/** HTTP adapter base URL (POST /m/{workspace}/c/{channel}). */
export function httpAdapterUrl(): string {
  return (process.env.MG_HTTP_URL ?? "http://localhost/http").replace(
    /\/+$/,
    "",
  );
}

/** Endpoints shown in generated device commands. */
export function messagingEndpoints(): MessagingEndpoints {
  const port = Number(process.env.MG_MQTT_PORT ?? 1883);
  return {
    httpUrl: httpAdapterUrl(),
    mqttHost: process.env.MG_MQTT_HOST ?? "localhost",
    mqttPort: Number.isInteger(port) && port > 0 ? port : 1883,
  };
}

/** ejad-store status endpoint base URL (GET /channels: ids it stores). */
export function ejadStoreUrl(): string {
  return (process.env.EJAD_STORE_STATUS_URL ?? "http://localhost:9019").replace(
    /\/+$/,
    "",
  );
}

/**
 * Channel ids the ejad-store service is storing now, or null when it does
 * not answer. Its status endpoint lists ids only (no auth, no data).
 */
export async function ejadStoreChannels(
  signal?: AbortSignal,
): Promise<string[] | null> {
  const timeout = AbortSignal.timeout(5_000);
  try {
    const response = await fetch(`${ejadStoreUrl()}/channels`, {
      cache: "no-store",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as { channels?: unknown };
    return Array.isArray(payload.channels)
      ? payload.channels.filter((id): id is string => typeof id === "string")
      : null;
  } catch {
    return null;
  }
}

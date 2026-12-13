// MCP endpoint for external AI agents (Claude Desktop, MCP Inspector, ...):
// Streamable HTTP, stateless, JSON responses. Every request:
//   1. Origin, when present, must be an allowed origin (DNS rebinding);
//   2. Authorization: Bearer <AI agent token>, checked with Atom (401 when
//      missing, invalid, expired or revoked; 403 for other tokens);
//   3. counts against the token's rate limit (AI_RATE_LIMIT_PER_MINUTE);
//   4. the token's workspace must have "AI assistant enabled" on (read with
//      the token itself; refused when off or unreadable);
//   5. runs initialize / tools/list / tools/call on a fresh MCP server.
// No AI model is called here. Tokens are never logged.

import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { aiRateLimitPerMinute, mcpAllowedOrigins } from "@/lib/ejad/ai/config";
import { authenticateAgent, isAuthFailure } from "@/lib/ejad/ai/mcp/auth";
import { originAllowed, sharedRateLimiter } from "@/lib/ejad/ai/mcp/limits";
import { createMcpServer } from "@/lib/ejad/ai/mcp/server";
import { agentWorkspaceSwitch } from "@/lib/ejad/ai/mcp/workspace-switch";
import { graphqlWithToken } from "@/lib/ejad/ai/tools/graphql";

export const dynamic = "force-dynamic";

/** A JSON-RPC error with no request id (transport-level refusal). */
function refuse(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
) {
  return Response.json(
    {
      jsonrpc: "2.0",
      error: { code: -32000, message, data: { code } },
      id: null,
    },
    { status, headers },
  );
}

async function handle(request: Request): Promise<Response> {
  if (!originAllowed(request.headers.get("origin"), mcpAllowedOrigins()))
    return refuse(
      403,
      "ORIGIN_NOT_ALLOWED",
      "This Origin may not call the MCP endpoint.",
    );

  const auth = await authenticateAgent(request.headers.get("authorization"));
  if (isAuthFailure(auth))
    return refuse(
      auth.status,
      auth.code,
      auth.message,
      auth.status === 401
        ? { "www-authenticate": 'Bearer realm="ejad-mcp"' }
        : {},
    );

  const retryAfter = sharedRateLimiter().hit(
    auth.agent.id,
    aiRateLimitPerMinute(),
    Date.now(),
  );
  if (retryAfter !== null)
    return refuse(
      429,
      "RATE_LIMITED",
      "Too many requests for this AI agent token; slow down.",
      { "retry-after": String(retryAfter) },
    );

  const aiSwitch = await agentWorkspaceSwitch(
    graphqlWithToken(auth.token),
    auth.agent.workspaceId,
  );
  if (aiSwitch === "off")
    return refuse(
      403,
      "AI_DISABLED",
      "The AI assistant is turned off for this workspace.",
    );
  if (aiSwitch === "unknown")
    return refuse(
      502,
      "ATOM_UNAVAILABLE",
      "The workspace could not be checked right now; try again.",
    );

  // Stateless: no sessions and no server-initiated stream.
  if (request.method !== "POST")
    return refuse(
      405,
      "METHOD_NOT_ALLOWED",
      "Use POST (stateless MCP endpoint).",
      {
        allow: "POST",
      },
    );

  const server = createMcpServer(auth);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  try {
    await server.connect(transport);
    return await transport.handleRequest(request);
  } finally {
    await server.close().catch(() => undefined);
  }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;

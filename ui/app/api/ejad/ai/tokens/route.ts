import { NextResponse } from "next/server";
import { z } from "zod";
import { getServerSession, getServerToken } from "@/lib/auth/session";
import { ABILITY_DENIED } from "@/lib/ejad/access";
import { atomErrorResponse, fail, loadAccess } from "@/lib/ejad/access-server";
import {
  AGENT_EXPIRY_DAYS,
  AGENT_SCOPES,
  AGENT_TOKEN_NAME_MAX,
} from "@/lib/ejad/ai/agent-tokens";
import {
  createAgentToken,
  listAgentTokens,
  workspaceNames,
} from "@/lib/ejad/ai/agent-tokens-server";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { graphqlServer } from "@/lib/graphql/server";

const gql = graphqlServer as GraphqlFn;

async function signedIn() {
  const session = await getServerSession();
  if (!session || !(await getServerToken())) return null;
  return session;
}

/** The signed-in user's AI agent tokens (never the token text). */
export async function GET() {
  if (!(await signedIn())) return fail("missing authentication", 401);
  try {
    const [tokens, names] = await Promise.all([
      listAgentTokens(gql),
      workspaceNames(gql).catch(() => new Map<string, string>()),
    ]);
    return NextResponse.json({
      tokens: tokens.map((token) => ({
        ...token,
        workspaceName: names.get(token.workspaceId) ?? null,
      })),
    });
  } catch (error) {
    return atomErrorResponse(error);
  }
}

const createSchema = z
  .object({
    name: z.string().trim().min(1).max(AGENT_TOKEN_NAME_MAX),
    workspaceId: z.guid(),
    scope: z.enum(AGENT_SCOPES),
    expiryDays: z.union(AGENT_EXPIRY_DAYS.map((d) => z.literal(d))),
  })
  .strict();

/**
 * Creates an AI agent token: Atom-scoped to one workspace (read +
 * subscribe). "read + commands" needs the Operator or Admin role there.
 * The token is in this response only.
 */
export async function POST(request: Request) {
  const session = await signedIn();
  if (!session) return fail("missing authentication", 401);
  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success)
    return fail(
      "Check the token's name, workspace, scope and expiry.",
      400,
      "BAD_REQUEST",
    );
  const input = parsed.data;
  const ability = input.scope === "commands" ? "manage" : "view";
  try {
    const access = await loadAccess(session.entityId, input.workspaceId);
    if (!access.can[ability])
      return fail(
        input.scope === "commands"
          ? "Only Operators and Admins can create read + commands tokens."
          : ABILITY_DENIED.view,
        403,
        "FORBIDDEN",
      );
    const created = await createAgentToken(gql, {
      name: input.name,
      workspaceId: input.workspaceId,
      scope: input.scope,
      expiresAt: new Date(Date.now() + input.expiryDays * 86_400_000),
    });
    return NextResponse.json(
      {
        token: created.token,
        item: {
          id: created.id,
          name: created.name,
          workspaceId: input.workspaceId,
          scope: input.scope,
          expiresAt: created.expiresAt,
        },
      },
      { status: 201, headers: { "cache-control": "no-store" } },
    );
  } catch (error) {
    return atomErrorResponse(error);
  }
}

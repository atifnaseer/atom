import { NextResponse } from "next/server";
import { getServerSession, getServerToken } from "@/lib/auth/session";
import { atomErrorResponse, fail } from "@/lib/ejad/access-server";
import {
  listAgentTokens,
  revokeAgentToken,
} from "@/lib/ejad/ai/agent-tokens-server";
import { isUuid } from "@/lib/ejad/messages";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import { graphqlServer } from "@/lib/graphql/server";

const gql = graphqlServer as GraphqlFn;
const NOT_FOUND = "This AI agent token does not exist or was already revoked.";

type Ctx = RouteContext<"/api/ejad/ai/tokens/[id]">;

/** Revokes one of the user's own AI agent tokens (no other token). */
export async function DELETE(_request: Request, ctx: Ctx) {
  const session = await getServerSession();
  if (!session || !(await getServerToken()))
    return fail("missing authentication", 401);
  const { id } = await ctx.params;
  if (!isUuid(id)) return fail(NOT_FOUND, 404, "NOT_FOUND");
  try {
    const mine = await listAgentTokens(gql);
    if (!mine.some((token) => token.id === id))
      return fail(NOT_FOUND, 404, "NOT_FOUND");
    await revokeAgentToken(gql, id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return atomErrorResponse(error);
  }
}

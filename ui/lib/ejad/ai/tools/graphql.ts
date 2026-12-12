// Atom GraphQL as the user behind an AI chat: the same contract as
// graphqlServer, with the token passed in instead of read from the login
// cookie (the tools run outside a request's cookies, e.g. in a chat loop).

import "server-only";
import type { GraphqlFn } from "@/lib/ejad/workspaces";
import {
  AtomGraphqlError,
  fetchGraphqlRaw,
  getGraphqlEndpoint,
} from "@/lib/graphql/client";

export function graphqlWithToken(
  token: string,
  signal?: AbortSignal,
): GraphqlFn {
  return async <T>({
    query,
    variables,
  }: {
    query: string;
    variables?: Record<string, unknown>;
  }) => {
    const { data, errors } = await fetchGraphqlRaw<T>(getGraphqlEndpoint(), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${token}`,
      },
      cache: "no-store",
      body: JSON.stringify({ query, variables }),
      signal,
    });
    if (errors.length > 0) throw new AtomGraphqlError(errors);
    return data as T;
  };
}

"use client";

import { useQuery } from "@tanstack/react-query";
import {
  WORKSPACES_QUERY,
  type WorkspaceList,
  workspaceListFrom,
} from "@/lib/ejad/workspaces";
import { graphqlClient } from "@/lib/graphql/client";

/**
 * The one cache entry for the workspace list. Every component reads it
 * through useWorkspaceList, so the key always holds a WorkspaceList (two
 * components caching different shapes under one key crashed /ai/tokens).
 */
export const WORKSPACE_LIST_KEY = ["ejad-workspaces"] as const;

export async function fetchWorkspaceList(
  signal?: AbortSignal,
): Promise<WorkspaceList> {
  return workspaceListFrom(
    await graphqlClient<unknown>({ query: WORKSPACES_QUERY, signal }),
  );
}

export function useWorkspaceList(options: { enabled?: boolean } = {}) {
  const query = useQuery({
    queryKey: WORKSPACE_LIST_KEY,
    enabled: options.enabled ?? true,
    queryFn: ({ signal }) => fetchWorkspaceList(signal),
  });
  const items = Array.isArray(query.data?.items) ? query.data.items : [];
  return { ...query, workspaces: items };
}

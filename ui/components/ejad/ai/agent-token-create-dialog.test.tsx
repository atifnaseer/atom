import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentTokenCreateDialog } from "@/components/ejad/ai/agent-token-create-dialog";
import { WORKSPACE_LIST_KEY } from "@/components/ejad/workspaces/use-workspace-list";

const mocks = vi.hoisted(() => ({ graphqlClient: vi.fn() }));

vi.mock("@/lib/graphql/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/graphql/client")>()),
  graphqlClient: mocks.graphqlClient,
}));

const WS = {
  id: "59c533c3-d794-4d4d-a2ff-3f74bab6bcde",
  name: "Smart Home Demo",
  alias: "smart-home",
  status: "active",
  tags: [],
  attributes: null,
  createdAt: "2026-12-01T00:00:00Z",
};

function renderDialog(seed?: unknown) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  if (seed !== undefined) queryClient.setQueryData(WORKSPACE_LIST_KEY, seed);
  render(
    <QueryClientProvider client={queryClient}>
      <AgentTokenCreateDialog onCreated={() => {}} />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  mocks.graphqlClient.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ roles: {} })),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("AgentTokenCreateDialog workspace list", () => {
  it("does not crash when the shared cache holds another shape (the /ai/tokens crash)", async () => {
    // What the Workspaces page used to cache under the same key.
    renderDialog({ tenants: { total: 1, items: [WS] } });
    expect(
      screen.getByRole("button", { name: "New token" }),
    ).toBeInTheDocument();
  });

  it("shows a friendly error when the workspaces cannot be loaded", async () => {
    mocks.graphqlClient.mockRejectedValue(new Error("Atom is restarting"));
    renderDialog();
    await userEvent.click(screen.getByRole("button", { name: "New token" }));
    expect(
      await screen.findByText("Couldn't load your workspaces"),
    ).toBeInTheDocument();
    expect(screen.queryByText("Atom is restarting")).not.toBeInTheDocument();
  });

  it("says so when the user has no workspace", async () => {
    mocks.graphqlClient.mockResolvedValue({ tenants: { total: 0, items: [] } });
    renderDialog();
    await userEvent.click(screen.getByRole("button", { name: "New token" }));
    expect(
      await screen.findByText(/not a member of any workspace/),
    ).toBeInTheDocument();
  });

  it("treats an unexpected response as a load error", async () => {
    mocks.graphqlClient.mockResolvedValue({ tenants: null });
    renderDialog();
    await userEvent.click(screen.getByRole("button", { name: "New token" }));
    expect(
      await screen.findByText("Couldn't load your workspaces"),
    ).toBeInTheDocument();
  });
});

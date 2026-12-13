import { describe, expect, it, vi } from "vitest";
import { agentWorkspaceSwitch } from "@/lib/ejad/ai/mcp/workspace-switch";

const WS = "dcb2b6e0-ec6a-4d46-b384-363918e729d4";
const gqlReturning = (tenant: unknown) =>
  vi.fn(async () => ({ tenant })) as never;

describe("agentWorkspaceSwitch", () => {
  it("is on unless the workspace turned the assistant off", async () => {
    expect(
      await agentWorkspaceSwitch(
        gqlReturning({ id: WS, attributes: null }),
        WS,
      ),
    ).toBe("on");
    expect(
      await agentWorkspaceSwitch(
        gqlReturning({ id: WS, attributes: { ai_assistant_enabled: true } }),
        WS,
      ),
    ).toBe("on");
    expect(
      await agentWorkspaceSwitch(
        gqlReturning({ id: WS, attributes: { ai_assistant_enabled: false } }),
        WS,
      ),
    ).toBe("off");
  });

  it("fails closed when the workspace cannot be read", async () => {
    expect(await agentWorkspaceSwitch(gqlReturning(null), WS)).toBe("unknown");
    expect(
      await agentWorkspaceSwitch(
        vi.fn(async () => {
          throw new Error("down");
        }) as never,
        WS,
      ),
    ).toBe("unknown");
  });
});

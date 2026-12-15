// @vitest-environment node
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import AiLayout from "@/app/(admin)/ai/layout";
import {
  aiGloballyEnabled,
  isAiApiPath,
  isAiPath,
} from "@/lib/ejad/ai/global-switch";
import { config, proxy } from "@/proxy";

const ROOT = path.resolve(__dirname, "../../..");
const ID = "0f1e2d3c-4b5a-4968-8776-655443322110";

/** Every route.ts under `dir`, as the URL path it serves. */
function routePaths(dir: string): string[] {
  const out: string[] = [];
  const walk = (abs: string) => {
    for (const name of readdirSync(abs)) {
      const child = path.join(abs, name);
      if (statSync(child).isDirectory()) walk(child);
      else if (name === "route.ts")
        out.push(
          `/${path
            .relative(path.join(ROOT, "app"), abs)
            .split(path.sep)
            .map((part) => (part.startsWith("[") ? ID : part))
            .join("/")}`,
        );
    }
  };
  walk(path.join(ROOT, dir));
  return out;
}

const AI_ROUTES = [
  ...routePaths("app/api/ejad/ai"),
  ...routePaths("app/api/mcp"),
];

afterEach(() => vi.unstubAllEnvs());

describe("EJAD_AI_ENABLED", () => {
  it("is on when unset or true, off for false/0/off/no", () => {
    expect(aiGloballyEnabled({})).toBe(true);
    for (const on of ["true", "1", "TRUE", " yes ", ""])
      expect(aiGloballyEnabled({ EJAD_AI_ENABLED: on })).toBe(true);
    for (const off of ["false", "FALSE", "0", "off", " No "])
      expect(aiGloballyEnabled({ EJAD_AI_ENABLED: off })).toBe(false);
  });

  it("knows the AI paths, and nothing that merely starts like one", () => {
    expect(isAiApiPath("/api/mcp")).toBe(true);
    expect(isAiApiPath("/api/ejad/ai/chat")).toBe(true);
    expect(isAiApiPath("/api/ejad/aim")).toBe(false);
    expect(isAiApiPath("/api/mcpx")).toBe(false);
    expect(isAiPath("/ai/tokens")).toBe(true);
    expect(isAiPath("/aim")).toBe(false);
  });

  it("finds the AI routes, including the AI-2 ones", () => {
    expect(AI_ROUTES).toEqual(
      expect.arrayContaining([
        "/api/mcp",
        "/api/ejad/ai/chat",
        "/api/ejad/ai/assistant",
        "/api/ejad/ai/suggestions",
        "/api/ejad/ai/insights",
        `/api/ejad/ai/confirmations/${ID}`,
        `/api/ejad/ai/confirmations/${ID}/send`,
        `/api/ejad/ai/agent-requests/${ID}`,
        "/api/ejad/ai/tokens",
      ]),
    );
  });

  it("sends every AI route through the proxy (matcher)", () => {
    expect(config.matcher).toEqual(
      expect.arrayContaining(["/api/ejad/ai/:path*", "/api/mcp/:path*"]),
    );
  });

  it.each(["false", "0"])(
    "answers 404 on every AI route, before auth, when %s",
    async (value) => {
      vi.stubEnv("EJAD_AI_ENABLED", value);
      for (const route of AI_ROUTES)
        for (const method of ["GET", "POST", "DELETE"]) {
          const response = proxy(
            new NextRequest(`http://localhost:3001${route}`, { method }),
          );
          expect(response.status, `${method} ${route}`).toBe(404);
          expect(await response.json()).toEqual({
            message: "Not found",
            code: "NOT_FOUND",
          });
        }
    },
  );

  it.each([undefined, "true"])(
    "lets AI routes through to their own checks when %s",
    (value) => {
      if (value !== undefined) vi.stubEnv("EJAD_AI_ENABLED", value);
      for (const route of AI_ROUTES) {
        const response = proxy(
          new NextRequest(`http://localhost:3001${route}`, { method: "POST" }),
        );
        // NextResponse.next(): no redirect to login, the route decides.
        expect(response.headers.get("x-middleware-next"), route).toBe("1");
      }
    },
  );

  it("404s the AI pages in their layout when off", () => {
    vi.stubEnv("EJAD_AI_ENABLED", "false");
    expect(() => AiLayout({ children: "page" })).toThrow();
    vi.stubEnv("EJAD_AI_ENABLED", "true");
    expect(AiLayout({ children: "page" })).toBe("page");
  });
});

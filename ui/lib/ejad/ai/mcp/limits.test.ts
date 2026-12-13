import { describe, expect, it } from "vitest";
import { createRateLimiter, originAllowed } from "@/lib/ejad/ai/mcp/limits";

describe("rate limit per token", () => {
  it("allows `limit` requests a minute per key, then says how long to wait", () => {
    const limiter = createRateLimiter();
    const t = 1_000_000;
    for (let i = 0; i < 3; i++) expect(limiter.hit("a", 3, t + i)).toBeNull();
    expect(limiter.hit("a", 3, t + 10)).toBe(60);
    // Another token has its own budget.
    expect(limiter.hit("b", 3, t + 10)).toBeNull();
    // The window slides.
    expect(limiter.hit("a", 3, t + 60_001)).toBeNull();
  });
});

describe("Origin check", () => {
  const allowed = ["http://localhost:3001"];
  it("allows clients without Origin and the allowed origins", () => {
    expect(originAllowed(null, allowed)).toBe(true);
    expect(originAllowed("http://localhost:3001", allowed)).toBe(true);
  });
  it("refuses any other origin, including rebinding hosts", () => {
    expect(originAllowed("http://evil.test:3001", allowed)).toBe(false);
    expect(originAllowed("http://localhost:3001.evil.test", allowed)).toBe(
      false,
    );
    expect(originAllowed("null", allowed)).toBe(false);
  });
});

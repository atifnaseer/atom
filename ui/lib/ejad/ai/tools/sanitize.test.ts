import { describe, expect, it } from "vitest";
import {
  isSecretField,
  REDACTED,
  redactText,
  sanitize,
} from "@/lib/ejad/ai/tools/sanitize";

describe("isSecretField", () => {
  it.each([
    "key",
    "keys",
    "secret",
    "sharedKey",
    "shared_key",
    "password",
    "wifi_password",
    "passwd",
    "accessToken",
    "token",
    "credentials",
    "Authorization",
    "api_key",
    "apiKey",
    "privateKey",
    "cookie",
  ])("%s is secret", (name) => expect(isSecretField(name)).toBe(true));

  it.each([
    "name",
    "id",
    "status",
    "monkey",
    "keyboard_layout",
    "value",
    "unit",
  ])("%s is not", (name) => expect(isSecretField(name)).toBe(false));
});

describe("redactText", () => {
  it.each([
    [
      "jwt eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl here",
      `jwt ${REDACTED} here`,
    ],
    ["token atom_pat_abcdefgh12345", `token ${REDACTED}`],
    ["Authorization: Bearer abc.def.ghi123456", `Authorization: ${REDACTED}`],
    ["use Basic ZGV2aWNlOmtleQ== please", `use ${REDACTED} please`],
    ["password=hunter2 ok", `${REDACTED} ok`],
    ["key: s3cr3t", REDACTED],
    ["AKIAABCDEFGHIJKLMNOP", REDACTED],
  ])("%s", (input, expected) => expect(redactText(input)).toBe(expected));

  it("replaces known secrets anywhere", () => {
    expect(redactText("xx-my-device-key-xx", ["my-device-key"])).toBe(
      `xx-${REDACTED}-xx`,
    );
  });

  it("truncates long text", () => {
    expect(redactText("a".repeat(500))).toHaveLength(201);
  });
});

describe("sanitize", () => {
  it("drops secret fields at any depth and keeps the rest", () => {
    expect(
      sanitize({
        id: "d1",
        key: "k",
        nested: { password: "p", list: [{ token: "t", ok: true }] },
        n: 1,
        b: false,
        nil: null,
        fn: () => 1,
      }),
    ).toEqual({
      id: "d1",
      nested: { list: [{ ok: true }] },
      n: 1,
      b: false,
      nil: null,
    });
  });

  it("survives cycles", () => {
    const a: Record<string, unknown> = { id: "a" };
    a.self = a;
    expect(sanitize(a)).toEqual({ id: "a" });
  });
});

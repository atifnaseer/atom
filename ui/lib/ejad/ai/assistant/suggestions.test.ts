import { describe, expect, it } from "vitest";
import {
  buildSuggestions,
  controllableDevices,
  MAX_SUGGESTIONS,
  MIN_SUGGESTIONS,
} from "@/lib/ejad/ai/assistant/suggestions";
import { translate } from "@/lib/ejad/i18n/core";
import type { MessageKey } from "@/lib/ejad/i18n/messages";

const m = (name: string, latestValue: unknown = 1) => ({
  name,
  unit: null,
  latestValue,
  latestTime: "2026-12-14T10:00:00.000Z",
});

/** A list_measurements result shaped like the Smart Home Demo. */
const HOME = {
  channels: [
    {
      channel: "Climate",
      channelId: "c1",
      measurements: [
        m("living-climate-01:temperature", 23.1),
        m("living-climate-01:humidity", 44),
        m("bedroom-climate-01:temperature", 21.5),
        m("bedroom-climate-01:humidity", 50),
      ],
    },
    {
      channel: "Energy",
      channelId: "c2",
      measurements: [
        m("main-energy-01:power", 900),
        m("main-energy-01:energy"),
      ],
    },
    {
      channel: "Safety",
      channelId: "c3",
      measurements: [
        m("kitchen-gas-01:gas", 150),
        m("kitchen-gas-01:smoke", false),
      ],
    },
  ],
};

const CONNECTIONS = {
  channels: [
    {
      channel: "Commands",
      channelId: "c4",
      publishers: [{ id: "app", name: "control-app-01" }],
      subscribers: [{ id: "plug", name: "living-plug-01" }],
    },
    {
      channel: "Climate",
      channelId: "c1",
      publishers: [{ id: "lc", name: "living-climate-01" }],
      subscribers: [],
    },
  ],
};

describe("buildSuggestions", () => {
  it("builds questions from the real measurements, with one command for Operators/Admins", () => {
    const list = buildSuggestions({
      measurements: HOME,
      connections: CONNECTIONS,
      canCommand: true,
    });
    expect(list.length).toBeGreaterThanOrEqual(MIN_SUGGESTIONS);
    expect(list.length).toBeLessThanOrEqual(MAX_SUGGESTIONS);
    expect(list.map((s) => s.key)).toEqual([
      "warmest",
      "offline",
      "power",
      "humidity",
      "alarms",
      "turnOn",
    ]);
    expect(list.filter((s) => s.command)).toEqual([
      { key: "turnOn", vars: { device: "living-plug-01" }, command: true },
    ]);
    expect(list.find((s) => s.key === "humidity")?.vars).toEqual({
      device: "living-climate-01",
    });
  });

  it("never suggests a command to Viewers", () => {
    const list = buildSuggestions({
      measurements: HOME,
      connections: CONNECTIONS,
      canCommand: false,
    });
    expect(list.some((s) => s.command || s.key === "turnOn")).toBe(false);
    expect(list).toHaveLength(MAX_SUGGESTIONS);
  });

  it("asks about one device's temperature when there is only one", () => {
    const list = buildSuggestions({
      measurements: {
        channels: [
          {
            channel: "Cold room",
            measurements: [m("fridge-01:temperature", 4)],
          },
        ],
      },
      connections: null,
      canCommand: false,
    });
    expect(list[0]).toEqual({
      key: "temperatureOf",
      vars: { device: "fridge-01" },
    });
    expect(list.map((s) => s.key)).toContain("channelSummary");
  });

  it("still offers 4 general questions with no stored data", () => {
    for (const measurements of [null, { channels: [] }, "garbage"])
      expect(
        buildSuggestions({
          measurements,
          connections: null,
          canCommand: true,
        }).map((s) => s.key),
      ).toEqual(["whatData", "listDevices", "offline", "recent"]);
  });

  it("does not offer to control a device that only reports to itself", () => {
    expect(
      controllableDevices({
        channels: [
          {
            publishers: [{ id: "a", name: "a" }],
            subscribers: [{ id: "a", name: "a" }],
          },
        ],
      }),
    ).toEqual([]);
    expect(controllableDevices(CONNECTIONS)).toEqual(["living-plug-01"]);
  });

  it("has an English and an Arabic sentence for every key", () => {
    const list = buildSuggestions({
      measurements: HOME,
      connections: CONNECTIONS,
      canCommand: true,
    });
    for (const s of list)
      for (const locale of ["en", "ar"] as const) {
        const text = translate(
          locale,
          `assistant.suggest.${s.key}` as MessageKey,
          s.vars,
        );
        expect(text).not.toMatch(/\{\w+\}/);
        if (s.vars.device) expect(text).toContain(s.vars.device);
      }
    expect(translate("ar", "assistant.suggest.warmest")).toBe(
      "أي غرفة هي الأدفأ الآن؟",
    );
  });
});

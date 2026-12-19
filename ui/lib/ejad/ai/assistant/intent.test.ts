import { describe, expect, it } from "vitest";
import {
  deviceInQuestion,
  dropSaveButtonSentences,
  isDashboardRequest,
  isDeviceQuestion,
  mentionsSaveButton,
} from "@/lib/ejad/ai/assistant/intent";

describe("isDashboardRequest", () => {
  it("spots requests to build or change a dashboard", () => {
    for (const q of [
      "Build a dashboard for the kitchen and utilities",
      "Add a humidity gauge for the bedroom to Villa Overview dashboard",
      "make me a new dashboard with the cold rooms",
      "Dashboard for the garage please",
      "Add a humidity gauge for the bedroom to Villa Overview",
      "remove the power chart from Energy",
      "أنشئ لوحة للمطبخ",
      "أضف مقياس رطوبة إلى لوحة Villa Overview",
    ])
      expect(isDashboardRequest(q), q).toBe(true);
  });

  it("leaves questions about data and existing dashboards alone", () => {
    for (const q of [
      "Which dashboards do I have?",
      "How warm is the bedroom?",
      "Show me a chart of the bedroom temperature",
      "Why isn't the leak sensor sending data?",
      "ما درجة حرارة غرفة النوم؟",
    ])
      expect(isDashboardRequest(q), q).toBe(false);
  });
});

describe("mentionsSaveButton", () => {
  it("finds an instruction to click Create or Apply", () => {
    expect(mentionsSaveButton("Click Create to save it.")).toBe(true);
    expect(mentionsSaveButton('Press "Apply changes".')).toBe(true);
    expect(mentionsSaveButton("انقر على إنشاء لحفظها")).toBe(true);
    expect(
      mentionsSaveButton("It can be reviewed with the option to create it."),
    ).toBe(true);
    expect(mentionsSaveButton("The draft could not be built.")).toBe(false);
  });
});

describe("dropSaveButtonSentences", () => {
  it("keeps everything but the sentences about Create / Apply", () => {
    expect(
      dropSaveButtonSentences(
        "Here is a draft. You cannot save it as a viewer. You can review it and click Create to save it.",
      ),
    ).toBe("Here is a draft. You cannot save it as a viewer.");
    expect(
      dropSaveButtonSentences('Your draft is ready, press "Create".'),
    ).toBe("");
  });
});

describe("device questions", () => {
  const devices = [
    { id: "plug", name: "living-plug-01" },
    { id: "plug10", name: "living-plug-010" },
    { id: "meter", name: "main-energy-01" },
    { id: "app", name: "control-app-01" },
  ];

  it("spots questions about a device's state", () => {
    for (const q of [
      "Explain living-plug-01",
      "Tell me about main-energy-01",
      "How is living-plug-01 doing?",
      "is living-plug-01 online",
      "اشرح living-plug-01",
    ])
      expect(isDeviceQuestion(q), q).toBe(true);
    expect(isDeviceQuestion("Turn on living-plug-01")).toBe(false);
  });

  it("finds the one device named, as a whole name", () => {
    expect(deviceInQuestion("Explain living-plug-01", devices)).toBe("plug");
    expect(deviceInQuestion("Explain LIVING-PLUG-010.", devices)).toBe(
      "plug10",
    );
    expect(deviceInQuestion("Explain the plug", devices)).toBeNull();
    expect(
      deviceInQuestion("Explain living-plug-01 and main-energy-01", devices),
    ).toBeNull();
  });
});

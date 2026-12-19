// Plain-text checks on the user's question and the model's answer that the
// conversation enforces in code, because a small model does not reliably
// follow the prompt alone.

const DASHBOARD_EN =
  /\b(build|create|make|design|generate|set ?up|add|put|include|remove|delete|drop|change|update|edit|new)\b[^.?!\n]{0,80}\bdashboards?\b|\bdashboards?\b[^.?!\n]{0,20}\b(for|with)\b/i;
const DASHBOARD_AR =
  /(أنشئ|انشئ|أنشِئ|اصنع|ابن|ابنِ|صمّم|صمم|أضف|اضف|احذف|أزل|عدّل|عدل|غيّر|غير|جديدة)[^.؟!\n]{0,80}لوح[ةه]|لوح[ةه][^.؟!\n]{0,20}(لـ|ل|عن|فيها)/;

// "Add a humidity gauge for the bedroom to Villa Overview": a widget change.
const WIDGET_EN =
  /\b(add|put|place|remove|delete|drop)\b[^.?!\n]{0,60}\b(widgets?|gauges?|charts?|graphs?|tiles?)\b/i;
const WIDGET_AR =
  /(أضف|اضف|ضع|احذف|أزل|ازل)[^.؟!\n]{0,60}(مقياس|رسم بياني|مخطط|ودجت|عنصر واجهة)/;

/** Whether the question asks to build or change a dashboard. */
export function isDashboardRequest(question: string): boolean {
  return (
    DASHBOARD_EN.test(question) ||
    DASHBOARD_AR.test(question) ||
    WIDGET_EN.test(question) ||
    WIDGET_AR.test(question)
  );
}

const SAVE_BUTTON_EN =
  /\b(click|press|tap|select|hit|choose|use)\b[^.!?\n]{0,40}\b(create|apply)\b|["“'‘]\s*(create dashboard|create|apply changes|apply)\s*["”'’]|\b(option|button)s?\b[^.!?\n]{0,20}\b(create|apply)\b/i;
const SAVE_BUTTON_AR = /(انقر|اضغط|اختر)[^.؟!\n]{0,40}(إنشاء|انشاء|تطبيق)/;

/** Whether an answer tells the user to click Create / Apply changes. */
export function mentionsSaveButton(text: string): boolean {
  return SAVE_BUTTON_EN.test(text) || SAVE_BUTTON_AR.test(text);
}

/** The answer without its sentences that tell the user to click Create / Apply. */
export function dropSaveButtonSentences(text: string): string {
  const sentences = text.match(/[^.!?؟\n]+(?:[.!?؟]+["”']?|\n|$)/g) ?? [text];
  return sentences
    .filter((sentence) => !mentionsSaveButton(sentence))
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

const DEVICE_QUESTION_EN =
  /\b(explain|describe|tell me about|status of|state of|what(?:'s| is) (?:going on|happening|up|wrong) with|how(?:'s| is) .{1,60} doing|is .{1,60} (?:ok|okay|working|online|reporting|connected)\b|overview of|summar(?:y|ise|ize))\b/i;
const DEVICE_QUESTION_AR =
  /(اشرح|وضّح|وضح|صف|ما حالة|ما وضع|كيف حال|أخبرني عن|اخبرني عن)/;

/** Whether the question asks about a thing's state ("Explain X", "how is X"). */
export function isDeviceQuestion(question: string): boolean {
  return DEVICE_QUESTION_EN.test(question) || DEVICE_QUESTION_AR.test(question);
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The one device whose name the question mentions as a whole word (the
 * longest wins when names overlap); null for none or several.
 */
export function deviceInQuestion(
  question: string,
  devices: { id: string; name: string }[],
): string | null {
  const found = devices.filter(
    (d) =>
      d.name.trim().length >= 3 &&
      new RegExp(
        `(^|[^\\p{L}\\p{N}_-])${escapeRe(d.name.trim())}($|[^\\p{L}\\p{N}_-])`,
        "iu",
      ).test(question),
  );
  const outer = found.filter(
    (d) =>
      !found.some(
        (o) =>
          o !== d &&
          o.name.length > d.name.length &&
          o.name.toLowerCase().includes(d.name.toLowerCase()),
      ),
  );
  return outer.length === 1 ? outer[0].id : null;
}

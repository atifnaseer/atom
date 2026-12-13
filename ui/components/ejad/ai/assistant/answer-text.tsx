"use client";

import type * as React from "react";

/** **bold** spans of one line as React nodes (never HTML). */
function inline(text: string, keyBase: string): React.ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*)/g).map((part, index) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? (
      // biome-ignore lint/suspicious/noArrayIndexKey: static text, never reordered
      <strong key={`${keyBase}-${index}`}>{part.slice(2, -2)}</strong>
    ) : (
      part
    ),
  );
}

const BULLET = /^\s*(?:[-*•]|\d+[.)])\s+/;

/**
 * The model's answer: paragraphs, simple lists and bold, nothing else.
 * Text direction follows the text itself (Arabic or English answers).
 */
export function AnswerText({ text: raw }: { text: string }) {
  // Streamed text may still carry the model's wrapper tags.
  const text = raw
    .replace(/<\/?response>/g, "")
    .replace(/<\/?(r(e(s(p(o(n(s(e)?)?)?)?)?)?)?)?$/, "")
    .trim();
  const blocks: React.ReactNode[] = [];
  let list: string[] = [];
  let paragraph: string[] = [];
  const flushList = () => {
    if (list.length === 0) return;
    const key = `l${blocks.length}`;
    blocks.push(
      <ul key={key} className="list-disc space-y-0.5 ps-5">
        {list.map((item, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: static text
          <li key={index}>{inline(item, `${key}-${index}`)}</li>
        ))}
      </ul>,
    );
    list = [];
  };
  const flushParagraph = () => {
    if (paragraph.length === 0) return;
    const key = `p${blocks.length}`;
    blocks.push(
      <p key={key} className="whitespace-pre-wrap">
        {inline(paragraph.join("\n"), key)}
      </p>,
    );
    paragraph = [];
  };
  for (const line of text.split("\n")) {
    if (BULLET.test(line)) {
      flushParagraph();
      list.push(line.replace(BULLET, ""));
    } else if (!line.trim()) {
      flushParagraph();
      flushList();
    } else {
      flushList();
      paragraph.push(line.replace(/^#{1,6}\s+/, ""));
    }
  }
  flushParagraph();
  flushList();
  return (
    <div dir="auto" className="grid gap-2 text-start leading-relaxed">
      {blocks}
    </div>
  );
}

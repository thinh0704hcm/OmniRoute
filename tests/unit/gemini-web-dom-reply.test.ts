import test from "node:test";
import assert from "node:assert/strict";
import { readGeminiDomSnapshot } from "../../open-sse/executors/gemini-web/domReply.ts";

function readReply({
  text = "pong",
  blocks = [],
  busy = false,
  inlineAction = false,
  previousReplyCount = 1,
}: {
  text?: string;
  blocks?: { localName: string; innerText: string; textContent: string }[];
  busy?: boolean;
  inlineAction?: boolean;
  previousReplyCount?: number;
} = {}) {
  const visible = { getClientRects: () => [1] };
  const body = {
    ...visible,
    innerText: text,
    contains: () => inlineAction,
    querySelectorAll: () =>
      blocks.map((block) => ({
        ...block,
        querySelector: () => (block.localName === "pre" ? block : null),
      })),
  };
  const reply = {
    innerText: `Gemini đã nói\n\n${text}`,
    closest: () => null,
    querySelector: (selector: string) => (selector === ".markdown" ? body : null),
    querySelectorAll: () => [visible],
  };
  const browser = {
    document: {
      querySelectorAll: (selector: string) =>
        selector === "model-response" ? [{ innerText: "old reply" }, reply] : busy ? [visible] : [],
    },
    getComputedStyle: () => ({ visibility: "visible" }),
  };
  const previous = { document: globalThis.document, getComputedStyle: globalThis.getComputedStyle };
  Object.assign(globalThis, browser);
  try {
    return readGeminiDomSnapshot({ previousReplyCount, hasTools: true });
  } finally {
    Object.assign(globalThis, previous);
  }
}

test("Gemini reads only the new answer body and ignores code-block actions and busy responses", () => {
  assert.deepEqual(readReply(), { generating: false, complete: true, text: "pong" });
  assert.equal(readReply({ inlineAction: true }).complete, false);
  assert.equal(readReply({ previousReplyCount: 2 }).text, "");
  assert.deepEqual(readReply({ busy: true }), { generating: true, complete: false, text: "" });
});

test("Gemini preserves literal fenced tool text and existing tool elements without wrapping bare JSON", () => {
  const json = '{"name":"get_weather","arguments":{"city":"New  York"}}';
  const literal = `<tool>${json}</tool>`;
  const rendered = literal.replace("New  York", "New York");
  assert.equal(
    readReply({
      text: rendered,
      blocks: [{ localName: "pre", innerText: rendered, textContent: literal }],
    }).text,
    literal
  );
  assert.equal(
    readReply({ text: json, blocks: [{ localName: "tool", innerText: json, textContent: json }] })
      .text,
    literal
  );
  assert.equal(readReply({ text: json }).text, json);
});

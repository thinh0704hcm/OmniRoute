import { setTimeout as wait } from "node:timers/promises";

// In the existing canary Patchright harness, open a fresh Codex conversation and select its model.
// Then call: console.log(JSON.stringify(await probeCodexComposer(page)));
// The probe writes a synthetic draft, reports counts only, and leaves Send untouched.
export const START = "OMNI_FIXTURE_START_7D64";
export const END = "OMNI_FIXTURE_END_7D64";
const PROMPT = [
  START,
  ...Array.from(
    { length: 74 },
    (_, index) =>
      `Section ${index + 1}: Keep **formatting** and \`literal code\`. Payload {"fixture":true}.`
  ),
  END,
].join("\n");

async function sampleComposer(composer, expected) {
  return composer.evaluate(
    (element, { expected, start, end }) => {
      const clone = element.cloneNode(true);
      for (const pill of clone.querySelectorAll(
        '[data-id^="plugin:"][data-keyword], [app-mention-path^="app://"][contenteditable="false"], [data-inline-selection-pill-cursor-target]'
      )) {
        pill.remove();
      }
      const legacy = [...clone.childNodes].map((child) => child.textContent ?? "").join("\n");
      const raw = clone.textContent ?? "";
      const rendered = element.innerText;
      let legacyPrefixChars = 0;
      const readback = legacy.trimStart();
      while (
        legacyPrefixChars < expected.length &&
        expected[legacyPrefixChars] === readback[legacyPrefixChars]
      ) {
        legacyPrefixChars += 1;
      }
      return {
        legacyChars: readback.length,
        legacyPrefixChars,
        renderedChars: rendered.length,
        rawChars: raw.length,
        renderedMatches: rendered === expected,
        legacyMatches: readback === expected,
        rawStartMarkers: raw.split(start).length - 1,
        rawEndMarkers: raw.split(end).length - 1,
        renderedStartMarkers: rendered.split(start).length - 1,
        renderedEndMarkers: rendered.split(end).length - 1,
        inlineChildren: [...element.children].filter((node) =>
          getComputedStyle(node).display.startsWith("inline")
        ).length,
        directChildren: element.childNodes.length,
        lineBreaks: element.querySelectorAll("br").length,
        hiddenDescendants: element.querySelectorAll('[aria-hidden="true"], [hidden]').length,
      };
    },
    { expected, start: START, end: END }
  );
}

function insertFixtureText(element, text) {
  if (document.activeElement !== element) element.focus();
  const selection = window.getSelection();
  if (document.activeElement !== element || !selection) return false;
  if (!selection.isCollapsed || !selection.anchorNode || !element.contains(selection.anchorNode)) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    selection.removeAllRanges();
    selection.addRange(range);
  }
  if (!selection.isCollapsed || !selection.anchorNode || !element.contains(selection.anchorNode)) {
    return false;
  }
  return document.execCommand("insertText", false, text);
}

export async function probeCodexComposer(page, expected = PROMPT, insertText = insertFixtureText) {
  if (new URL(page.url()).origin !== "https://chatgpt.com") {
    throw new Error("Open an authenticated chatgpt.com Codex page first.");
  }
  const composer = page
    .locator('[data-codex-composer="true"][contenteditable="true"]')
    .filter({ visible: true });
  if ((await composer.count()) !== 1 || (await composer.innerText()).trim()) {
    throw new Error("Use a fresh Codex conversation with one empty composer.");
  }
  const empty = await sampleComposer(composer, expected);
  await composer.fill("");
  await composer.focus();
  const afterClear = await sampleComposer(composer, expected);
  const inserted = await composer.evaluate(insertText, expected);
  const immediately = await sampleComposer(composer, expected);
  await wait(300);
  const after300ms = await sampleComposer(composer, expected);
  await wait(1700);
  const after2s = await sampleComposer(composer, expected);
  return {
    expectedChars: expected.length,
    inserted,
    empty,
    afterClear,
    immediately,
    after300ms,
    after2s,
  };
}

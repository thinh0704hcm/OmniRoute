// @vitest-environment jsdom
//
// The Add API key modal stays mounted by callers that only toggle `isOpen`.
// Closing it (X, Cancel, or the parent closing after a successful save) used to
// keep the whole form: reopening showed the previous API key, the bulk-add text
// and the bulk tab. Every open must start from a fresh form, while a failed save
// keeps the typed input so the user can fix it.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodeWebAccountCredentials } from "@omniroute/open-sse/utils/webAccountCredentials.ts";
import AddApiKeyModal from "../AddApiKeyModal";

vi.mock("next/navigation", () => ({
  useParams: () => ({ id: "openai" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: (ns?: string) => (k: string) => (ns ? `${ns}.${k}` : k),
}));

type ModalProps = React.ComponentProps<typeof AddApiKeyModal>;

const cleanups: Array<() => void> = [];

function mountModal(initial: Partial<ModalProps>) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  let current: ModalProps = {
    isOpen: true,
    provider: "openai",
    providerName: "OpenAI",
    isCompatible: false,
    existingConnectionNames: [],
    onSave: vi.fn().mockResolvedValue(undefined),
    onClose: vi.fn(),
    ...initial,
  };
  const render = (patch: Partial<ModalProps> = {}) => {
    current = { ...current, ...patch };
    act(() => root.render(<AddApiKeyModal {...current} />));
  };
  render();
  cleanups.push(() => {
    act(() => root.unmount());
    container.remove();
  });
  // The shared Modal is a kit Dialog (Radix) since KEA-7886: its content is portaled to
  // document.body, so queries start there (the container is a child of body).
  return { container: document.body, render };
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    field instanceof HTMLTextAreaElement
      ? window.HTMLTextAreaElement.prototype
      : window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  act(() => {
    setter?.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function apiKeyInput(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector('input[type="password"]');
}

function nameInput(container: HTMLElement): HTMLInputElement | null {
  return container.querySelector('input[placeholder="providers.productionKey"]');
}

function buttonByText(text: string): HTMLButtonElement | undefined {
  return Array.from(document.body.querySelectorAll("button")).find(
    (b) => b.textContent?.trim() === text
  );
}

function inputByLabel(label: string) {
  return Array.from(document.body.querySelectorAll("label")).find((element) =>
    element.textContent?.trim().startsWith(label)
  )?.control as HTMLInputElement;
}

function closeAndReopen(render: (patch?: Partial<ModalProps>) => void, reopen = {}) {
  render({ isOpen: false });
  render({ isOpen: true, ...reopen });
}

describe("AddApiKeyModal resets its form between opens", () => {
  beforeEach(() => {
    (
      globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve({
          ok: true,
          json: async () => ({ valid: true }),
          text: async () => "",
        } as Response)
      )
    );
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => undefined,
      removeItem: () => undefined,
      clear: () => undefined,
    });
  });

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    document.body.innerHTML = "";
    vi.unstubAllGlobals();
  });

  it("clears the typed API key after close and reopen", () => {
    const { container, render } = mountModal({});
    const input = apiKeyInput(container);
    expect(input).not.toBeNull();
    setFieldValue(input as HTMLInputElement, "sk-previous-secret");
    expect(apiKeyInput(container)?.value).toBe("sk-previous-secret");

    closeAndReopen(render);

    expect(apiKeyInput(container)?.value).toBe("");
  });

  it("returns to single mode with an empty bulk textarea after close and reopen", () => {
    const { container, render } = mountModal({});
    act(() => buttonByText("providers.bulkTabBulkAdd")?.click());
    const textarea = container.querySelector("textarea");
    expect(textarea).not.toBeNull();
    setFieldValue(textarea as HTMLTextAreaElement, "first|sk-one\nsecond|sk-two");

    closeAndReopen(render);

    // Back on the single-key form, not the bulk tab.
    expect(container.querySelector("textarea")).toBeNull();
    expect(apiKeyInput(container)).not.toBeNull();
    act(() => buttonByText("providers.bulkTabBulkAdd")?.click());
    expect(container.querySelector("textarea")?.value).toBe("");
  });

  it("starts empty after a successful save closes the modal", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { container, render } = mountModal({ onSave });
    setFieldValue(apiKeyInput(container) as HTMLInputElement, "sk-saved-key");

    await act(async () => {
      buttonByText("providers.save")?.click();
    });
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0][0]).toMatchObject({ apiKey: "sk-saved-key", name: "main" });

    // The parent closes the modal after a successful save, then the user adds another key.
    closeAndReopen(render, { existingConnectionNames: ["main"] });

    expect(apiKeyInput(container)?.value).toBe("");
    expect(nameInput(container)?.value).toBe("main-2");
  });

  it("replaces an edited name with a fresh unique default on reopen", () => {
    const { container, render } = mountModal({ existingConnectionNames: ["main"] });
    expect(nameInput(container)?.value).toBe("main-2");
    setFieldValue(nameInput(container) as HTMLInputElement, "my-custom-name");

    closeAndReopen(render, { existingConnectionNames: ["main", "my-custom-name"] });

    expect(nameInput(container)?.value).toBe("main-2");
  });

  it("keeps the typed input and shows the error when the save fails", async () => {
    const onSave = vi.fn().mockResolvedValue("upstream rejected the key");
    const { container } = mountModal({ onSave });
    setFieldValue(apiKeyInput(container) as HTMLInputElement, "sk-rejected-key");

    await act(async () => {
      buttonByText("providers.save")?.click();
    });

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(apiKeyInput(container)?.value).toBe("sk-rejected-key");
    expect(container.textContent).toContain("upstream rejected the key");
  });

  it("defaults Codex to account sign-in and requires a 2FA secret before validating", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { container } = mountModal({ provider: "chatgpt-web-codex", onSave });
    expect(container.querySelector('[role="dialog"] h2')?.textContent).toMatch(/account sign-in/i);
    expect(container.textContent).not.toContain("Required cookie:");
    const password = inputByLabel("Password");
    expect(password.type).toBe("password");
    expect(password.autocomplete).toBe("off");
    const value = 'dummy"pass\\word';
    setFieldValue(inputByLabel("Email"), "test-account@example.invalid");
    setFieldValue(password, value);
    await act(async () => buttonByText("providers.save")?.click());
    expect(fetch).not.toHaveBeenCalled();
    setFieldValue(inputByLabel("2FA secret"), "A".repeat(16));
    await act(async () => buttonByText("providers.save")?.click());
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(decodeWebAccountCredentials(onSave.mock.calls[0][0].apiKey).password).toBe(value);
  });

  it("offers the previous Codex cookie form and preserves its payload", async () => {
    const onSave = vi.fn().mockResolvedValue(undefined);
    const { container } = mountModal({ provider: "chatgpt-web-codex", onSave });
    expect(buttonByText("Session cookie instead")).toBeDefined();
    act(() => buttonByText("Session cookie instead")?.click());
    expect(container.textContent).toContain("Required cookie:");
    setFieldValue(apiKeyInput(container) as HTMLInputElement, "Cookie: fixture-cookie");
    await act(async () => buttonByText("providers.save")?.click());
    expect(onSave.mock.calls[0][0].apiKey).toBe(
      JSON.stringify({ version: 1, cookie: "fixture-cookie" })
    );
  });

  it("submits web account bulk lines in order, stopping after a challenge", async () => {
    const bulk = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: 1 }) })
      .mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: 0,
          errors: [{ index: 0, message: "provider challenge", stop: true }],
        }),
      });
    vi.stubGlobal("fetch", bulk);
    const { container } = mountModal({ provider: "gemini-web-task" });
    act(() => buttonByText("providers.bulkTabBulkAdd")?.click());
    setFieldValue(
      container.querySelector("textarea")!,
      [
        "first|first@example.invalid|dummy-one",
        'second|login:{"account":"second@example.invalid","password":"dummy|two"}',
        "third|third@example.invalid|dummy-three",
      ].join("\n")
    );
    await act(async () => buttonByText("providers.bulkAddAllKeys")?.click());
    expect(bulk).toHaveBeenCalledTimes(2);
    const entries = bulk.mock.calls.map(([, req]) => JSON.parse(req.body).entries);
    expect(entries.map((entry) => entry.map((item) => item.name))).toEqual([["first"], ["second"]]);
    expect(decodeWebAccountCredentials(entries[1][0].apiKey).password).toBe("dummy|two");
    const statuses = container.querySelector('ul[aria-live="polite"]')?.textContent;
    expect(statuses).toContain("Line 2: failed");
    expect(statuses).not.toContain("second@example.invalid");
    expect(statuses).not.toContain("provider challenge");
  });

  it("waits for the first Gemini phone approval before sending the next bulk entry", async () => {
    vi.useFakeTimers();
    try {
      let finishFirst!: (response: Response) => void;
      const pending = new Promise<Response>((resolve) => {
        finishFirst = resolve;
      });
      const accepted = { ok: true, json: async () => ({ success: 1 }) } as Response;
      let started = 0;
      const network = vi.fn((url: string) => {
        if (url === "/api/providers/bulk")
          return ++started === 1 ? pending : Promise.resolve(accepted);
        return Promise.resolve({
          ok: true,
          json: async () => ({ status: "waiting_for_phone_approval", matchNumber: "42" }),
        });
      });
      vi.stubGlobal("fetch", network);
      const onClose = vi.fn();
      const { container } = mountModal({ provider: "gemini-web-task", onClose });
      act(() => buttonByText("providers.bulkTabBulkAdd")?.click());
      setFieldValue(
        container.querySelector("textarea")!,
        ["first|first@example.invalid|dummy-one", "second|second@example.invalid|dummy-two"].join(
          "\n"
        )
      );
      await act(async () => buttonByText("providers.bulkAddAllKeys")?.click());
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(container.querySelector('[role="status"]')?.textContent).toContain("Match number: 42");
      expect(started).toBe(1);
      await act(async () => finishFirst(accepted));
      expect(started).toBe(2);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(container.querySelector("textarea")?.value).toBe("");
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

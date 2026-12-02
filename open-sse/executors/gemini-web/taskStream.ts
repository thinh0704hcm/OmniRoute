import { randomUUID } from "node:crypto";

import { buildErrorBody } from "../../utils/error.ts";
import type { ExecuteInput, ExecutorExecuteResult } from "../base.ts";

export interface GeminiTaskCapture {
  id: string;
  created: number;
  readonly text: string;
  observe(text: string): void;
}

export async function streamGeminiTask(
  input: ExecuteInput,
  run: (input: ExecuteInput, capture: GeminiTaskCapture) => Promise<ExecutorExecuteResult>
): Promise<ExecutorExecuteResult> {
  const abort = new AbortController();
  const signal = input.signal ? AbortSignal.any([input.signal, abort.signal]) : abort.signal;
  const encoder = new TextEncoder();
  const first = Promise.withResolvers<void>();
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);
  const model = input.model || "gemini-4-neon";
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  let emitted = "";
  let previous = "";
  let cancelled = false;
  let tail: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const encode = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = (delta: { role?: string; content?: string }) =>
    encode({
      id,
      object: "chat.completion.chunk",
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    });
  const body = new ReadableStream<Uint8Array>({
    start(streamController) {
      controller = streamController;
    },
    cancel(reason: unknown) {
      cancelled = true;
      abort.abort(reason ?? new DOMException("Gemini stream cancelled", "AbortError"));
      return tail?.cancel().catch(() => {});
    },
  });
  const capture: GeminiTaskCapture = {
    id,
    created,
    get text() {
      return emitted;
    },
    observe(text) {
      const candidate = previous;
      previous = text;
      // Only publish a prefix observed twice. Keep the trailing word buffered
      // because Gemini may replace it when it reformats the current paragraph.
      if (signal.aborted || !controller.desiredSize || controller.desiredSize < 0) return;
      if (!candidate.startsWith(emitted) || !text.startsWith(candidate)) return;
      const stable = candidate.replace(/\s*\S*$/, "");
      const delta = stable.slice(emitted.length);
      if (!delta) return;
      controller.enqueue(
        encoder.encode((emitted ? "" : chunk({ role: "assistant" })) + chunk({ content: delta }))
      );
      emitted = stable;
      first.resolve();
    },
  };

  const turn = run({ ...input, signal }, capture);
  const ready = await Promise.race([first.promise.then(() => undefined), turn]);
  if (ready && !emitted) return ready;

  void (async () => {
    try {
      const result = await turn;
      const response = result instanceof Response ? result : result.response;
      if (cancelled) return;
      if (!response.ok) {
        const parsed = await response.json().catch(() => null);
        if (cancelled) return;
        const message = typeof parsed?.error === "string" ? parsed.error : parsed?.error?.message;
        const error = buildErrorBody(response.status, message || "Gemini Web task failed", null, {
          code: parsed?.error?.code,
        });
        controller.enqueue(encoder.encode(encode(error) + "data: [DONE]\n\n"));
      } else if (response.body) {
        const reader = response.body.getReader();
        tail = reader;
        for (;;) {
          const next = await reader.read();
          if (cancelled || next.done) break;
          controller.enqueue(next.value);
        }
      }
      if (!cancelled) controller.close();
    } catch (error) {
      if (!cancelled) controller.error(error);
    } finally {
      tail?.releaseLock();
    }
  })();

  return {
    response: new Response(body, {
      headers: { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache" },
    }),
    url: "https://gemini.google.com/app",
    headers: {},
    transformedBody: input.body,
  };
}

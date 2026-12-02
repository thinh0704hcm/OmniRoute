import { useEffect, useRef, useState } from "react";
import { v4 as uuidv4 } from "uuid";

export function useWebAccountAction(isOpen: boolean, canUsePhone: boolean) {
  const [phoneApproval, setPhoneApproval] = useState<{ matchNumber?: string } | null>(null);
  const active = useRef<AbortController | null>(null);
  useEffect(() => {
    if (isOpen) return () => active.current?.abort();
  }, [isOpen]);

  async function request<T>(
    url: string,
    body: string,
    explicitSignIn: boolean,
    read: (response: Response) => Promise<T>
  ) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (!explicitSignIn) {
      return read(await fetch(url, { method: "POST", headers, body }));
    }

    const controller = new AbortController();
    active.current?.abort();
    active.current = controller;
    const action = uuidv4();
    headers["x-omniroute-web-login-action"] = action;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = async () => {
      try {
        const response = await fetch(`/api/providers/validate?action=${action}`, {
          cache: "no-store",
          signal: controller.signal,
        });
        if (response.ok && !controller.signal.aborted) {
          const status = await response.json();
          if (!controller.signal.aborted && status.status === "waiting_for_phone_approval") {
            setPhoneApproval({
              matchNumber:
                typeof status.matchNumber === "string" && /^\d{1,3}$/.test(status.matchNumber)
                  ? status.matchNumber
                  : undefined,
            });
          }
        }
      } catch {
        // The sign-in request owns the terminal result.
      }
      if (!controller.signal.aborted) timer = setTimeout(poll, 1_000);
    };
    if (canUsePhone) timer = setTimeout(poll, 1_000);
    try {
      const result = await read(
        await fetch(url, { method: "POST", headers, body, signal: controller.signal })
      );
      controller.signal.throwIfAborted();
      return result;
    } finally {
      clearTimeout(timer);
      if (active.current === controller) {
        controller.abort();
        active.current = null;
        setPhoneApproval(null);
      }
    }
  }

  return { phoneApproval, request };
}

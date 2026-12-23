import { useEffect, useRef } from "react";

/** Manual reads have no query observer. Discard late results when the editor changes targets. */
export function useEditorRead(scope: string) {
  const current = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => current.current?.abort(), [scope]);

  return async function read<T>(load: (signal: AbortSignal) => Promise<T>) {
    current.current?.abort();
    const controller = new AbortController();
    current.current = controller;
    try {
      const result = await load(controller.signal);
      if (!controller.signal.aborted) return result;
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      if (current.current === controller) current.current = undefined;
    }
  };
}

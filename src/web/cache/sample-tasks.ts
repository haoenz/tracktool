import { stats } from "./cache-options.js";
import type {
  SampleTask,
  SampleOutput,
  SampleResponse,
} from "./sample-messages.js";

// Terminating the worker cancels synchronous geodesic work even mid-segment.
export function runSampleTask<T extends SampleTask>(
  task: T,
  signal?: AbortSignal,
) {
  return new Promise<SampleOutput<T> | undefined>((resolve, reject) => {
    signal?.throwIfAborted();
    let worker: Worker;
    try {
      worker = new Worker(new URL("./samples.worker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      resolve(undefined);
      return;
    }
    const finish = (value?: SampleOutput<T>) => {
      clearTimeout(timeout);
      worker.terminate();
      signal?.removeEventListener("abort", abort);
      resolve(value);
    };
    const abort = () => {
      reject(signal?.reason);
      finish();
    };
    const timeout = setTimeout(() => finish(), 20000);
    signal?.addEventListener("abort", abort, { once: true });
    worker.onmessage = ({ data }: MessageEvent<SampleResponse<T>>) => {
      if (task.op === "analysis") {
        stats.analysisReads++;
        if (data?.hit) stats.analysisHits++;
      }
      finish(data?.value);
    };
    worker.onerror = worker.onmessageerror = () => finish();
    try {
      worker.postMessage(task);
    } catch {
      finish();
    }
  });
}

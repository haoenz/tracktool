import { stats } from "./cache-options.js";
import type { SampleTask } from "./samples.worker.js";
import type { TrackAnalysis } from "../../shared/track-analysis.js";
import type { TrackGeoJSON } from "../../shared/map.js";

type Output<T extends SampleTask> = T extends { op: "geometry" }
  ? TrackGeoJSON
  : TrackAnalysis;
// Terminating the worker cancels synchronous geodesic work even mid-segment.
export function runSampleTask<T extends SampleTask>(
  task: T,
  signal?: AbortSignal,
) {
  return new Promise<Output<T> | undefined>((resolve, reject) => {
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
    const finish = (value?: Output<T>) => {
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
    worker.onmessage = ({
      data,
    }: MessageEvent<{ value: Output<T>; hit?: boolean } | undefined>) => {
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

import { LruStore } from "../../shared/lru.js";
import type { GeometryCatalog } from "../../shared/packed.js";
import type { OverviewRequest, TileResult } from "./overview-messages.js";

type Listener = (bytes?: ArrayBuffer) => void;
interface TileJob {
  path: string;
  id: number;
  listeners: Set<Listener>;
  timer: ReturnType<typeof setTimeout>;
}
let worker: Worker | undefined,
  version = "",
  serial = 0;
const pending = new Map<number, TileJob>();
const recent = new LruStore<string, ArrayBuffer>(
  64,
  4 * 1024 ** 2,
  (bytes) => bytes.byteLength,
);

function finish(id: number, bytes?: ArrayBuffer) {
  const job = pending.get(id);
  if (!job) return;
  clearTimeout(job.timer);
  pending.delete(id);
  if (bytes) recent.set(job.path, bytes);
  for (const listener of job.listeners) listener(bytes);
}

function cancel(id: number) {
  if (!pending.has(id)) return;
  worker?.postMessage({ cancel: id } satisfies OverviewRequest);
  finish(id);
}

export function stopOverview() {
  worker?.terminate();
  worker = undefined;
  version = "";
  recent.clear();
  for (const id of pending.keys()) finish(id);
}
export function startOverview(catalog: GeometryCatalog) {
  if (worker && version === catalog.version) return;
  stopOverview();
  const instance = new Worker(
    new URL("./overview.worker.ts", import.meta.url),
    { type: "module" },
  );
  worker = instance;
  version = catalog.version;
  instance.onerror = () => {
    if (instance === worker) stopOverview();
  };
  instance.onmessage = ({ data }: MessageEvent<TileResult>) =>
    finish(data.id, data.bytes);
  instance.postMessage(catalog);
}

function subscribe(job: TileJob, signal: AbortSignal) {
  return new Promise<ArrayBuffer | undefined>((resolve) => {
    const receive: Listener = (bytes) => {
      signal.removeEventListener("abort", abort);
      // MapLibre transfers the buffer to a worker, detaching it from this thread.
      resolve(bytes?.slice(0));
    };
    const abort = () => {
      job.listeners.delete(receive);
      if (!job.listeners.size) cancel(job.id);
      receive();
    };
    job.listeners.add(receive);
    signal.addEventListener("abort", abort, { once: true });
  });
}

export async function localTile(path: string, signal: AbortSignal) {
  const tile =
    /^\/api\/overview\/tiles\/([a-f0-9]{32})\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(
      path,
    );
  if (!worker || !tile || tile[1] !== version) return;
  signal.throwIfAborted();
  const cached = recent.get(path);
  if (cached) return cached.slice(0);
  for (const job of pending.values()) {
    if (job.path === path) return subscribe(job, signal);
  }
  // Only distinct tiles consume queue slots and start a fallback deadline.
  if (pending.size >= 16) return;
  const id = ++serial;
  const job: TileJob = {
    path,
    id,
    listeners: new Set(),
    timer: setTimeout(() => cancel(id), 1800),
  };
  pending.set(id, job);
  const result = subscribe(job, signal);
  worker.postMessage({
    id,
    z: Number(tile[2]),
    x: Number(tile[3]),
    y: Number(tile[4]),
  } satisfies OverviewRequest);
  return result;
}

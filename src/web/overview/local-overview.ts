import type { OverviewRequest, TileResult } from "./overview-messages.js";
import type { GeometryCatalog } from "../../shared/packed.js";
let worker: Worker | undefined,
  version = "",
  serial = 0;
const pending = new Map<number, (bytes?: ArrayBuffer) => void>();
export function stopOverview() {
  worker?.terminate();
  worker = undefined;
  version = "";
  for (const resolve of pending.values()) resolve();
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
    pending.get(data.id)?.(data.bytes);
  instance.postMessage(catalog);
}
export async function localTile(path: string, signal: AbortSignal) {
  const tile =
    /^\/api\/overview\/tiles\/([a-f0-9]{32})\/(\d+)\/(\d+)\/(\d+)\.pbf$/.exec(
      path,
    );
  if (!worker || !tile || tile[1] !== version || pending.size >= 16) return;
  signal.throwIfAborted();
  const instance = worker,
    id = ++serial;
  return new Promise<ArrayBuffer | undefined>((resolve) => {
    const cancel = () => {
      instance.postMessage({ cancel: id } satisfies OverviewRequest);
      finish();
    };
    const timeout = setTimeout(cancel, 1800);
    const finish = (bytes?: ArrayBuffer) => {
      clearTimeout(timeout);
      pending.delete(id);
      signal.removeEventListener("abort", cancel);
      resolve(bytes);
    };
    pending.set(id, finish);
    signal.addEventListener("abort", cancel, { once: true });
    instance.postMessage({
      id,
      z: Number(tile[2]),
      x: Number(tile[3]),
      y: Number(tile[4]),
    } satisfies OverviewRequest);
  });
}

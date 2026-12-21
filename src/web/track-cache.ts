import {
  batchLimit,
  pointLimit,
  splitBatch,
  type GeometryCatalog,
} from "../shared/packed.js";
import { detailGeometry } from "../shared/overview-geometry.js";
import { z } from "zod";
import {
  OverviewCrs,
  OverviewExtentSchema,
  OverviewEntry,
  OverviewVersion,
  type OverviewStatus,
} from "../shared/overview.js";
import { request } from "./api.js";
import {
  preferences,
  MiB,
  changes,
  stats,
  storageError,
} from "./cache-options.js";
import { localKeys, localRead, localWrite, localSize } from "./local-store.js";
import { objectKey, readGeometry } from "./local-geometry.js";
import { startOverview, stopOverview } from "./local-overview.js";

let current: GeometryCatalog | undefined;
const budget = () => preferences.tracks * MiB;
const catalogKey = (version: string) => "catalog-v1/" + version;
const catalogSchema = z.object({
  version: OverviewVersion,
  archiveId: z.string(),
  crs: OverviewCrs,
  entries: z.array(OverviewEntry),
  fragments: z.record(
    z.string(),
    z.object({
      visible: OverviewExtentSchema.optional(),
      tunnels: OverviewExtentSchema.optional(),
    }),
  ),
});
function parseCatalog(data: ArrayBuffer, version: string): GeometryCatalog {
  const catalog = catalogSchema.parse(
    JSON.parse(new TextDecoder().decode(data)),
  );
  if (
    catalog.version !== version ||
    new Set(catalog.entries.map((e) => e.id)).size !== catalog.entries.length
  )
    throw new Error("轨迹目录版本或条目不匹配");
  return catalog;
}
let ready: GeometryCatalog | undefined;
function publish(value?: GeometryCatalog) {
  ready = value;
  changes.dispatchEvent(new Event("catalog"));
}
export function subscribeCatalog(listener: () => void) {
  changes.addEventListener("catalog", listener);
  return () => changes.removeEventListener("catalog", listener);
}
export const readyCatalog = () => ready;
export function matchesCatalog(
  catalog: GeometryCatalog | undefined,
  status?: OverviewStatus,
): catalog is GeometryCatalog {
  return (
    !!catalog &&
    catalog.version === status?.version &&
    catalog.archiveId === status.archiveId &&
    catalog.crs === status.crs &&
    catalog.entries.length === status.summary?.entries
  );
}
export function currentCatalog(status?: OverviewStatus) {
  return matchesCatalog(current, status) ? current : undefined;
}
let restoring: Promise<void> | undefined;
// A cold browser must not wait for the catalog download to show the first page.
export async function waitForCachedCatalog() {
  if (!restoring || current) return;
  await Promise.race([
    restoring,
    new Promise((resolve) => setTimeout(resolve, 150)),
  ]);
}
async function restoreCatalog(status: OverviewStatus, signal: AbortSignal) {
  const version = status.version!;
  const cached = await localRead("tracks", catalogKey(version));
  if (!cached || signal.aborted) return;
  const data = parseCatalog(cached.data, version);
  if (matchesCatalog(data, status)) current = data;
}
async function getCatalog(status: OverviewStatus, signal: AbortSignal) {
  await restoring;
  signal.throwIfAborted();
  if (matchesCatalog(current, status)) return current;
  const version = status.version!;
  const key = catalogKey(version);
  const data = await (
    await request("/api/overview/catalog?version=" + version, undefined, signal)
  ).arrayBuffer();
  const catalog = parseCatalog(data, version);
  if (!matchesCatalog(catalog, status))
    throw new Error("轨迹目录与当前版本不符");
  await localWrite("tracks", budget(), [{ key, data }], [], signal);
  return catalog;
}
async function synchronize(status: OverviewStatus, signal: AbortSignal) {
  const version = status.version!;
  stats.sync = "正在检查轨迹版本";
  const catalog = await getCatalog(status, signal);
  signal.throwIfAborted();
  current = catalog;
  const rows = new Map<string, OverviewEntry>();
  for (const row of catalog.entries) {
    if (!row.error && row.points <= pointLimit)
      rows.set(objectKey(catalog.archiveId, row), row);
  }
  const keys = await localKeys("tracks");
  signal.throwIfAborted();
  const present = new Set(keys);
  const missing = [...rows].filter(([key]) => !present.has(key));
  let completed = rows.size - missing.length;
  const progress = () => {
    stats.sync = `已缓存 ${completed} / ${rows.size} 份轨迹几何`;
  };
  progress();
  const obsolete = keys.filter(
    (key) => key !== catalogKey(version) && !rows.has(key),
  );
  if (obsolete.length)
    await localWrite("tracks", budget(), [], obsolete, signal);
  // Do not cycle through an entire archive on each reload when the user's
  // limit fits only part of it. Keep the existing working set.
  let free = budget() - (await localSize("tracks"));
  let offset = 0;
  while (offset < missing.length && free > 0) {
    signal.throwIfAborted();
    const start = offset;
    let points = 0;
    while (
      offset < missing.length &&
      offset - start < batchLimit &&
      points + missing[offset]![1].points <= pointLimit
    ) {
      points += missing[offset++]![1].points;
    }
    const batch = missing.slice(start, offset);
    const response = await request(
      "/api/overview/packed",
      { version, ids: batch.map(([, e]) => e.id) },
      signal,
    );
    const data = await response.arrayBuffer();
    stats.packedBytes += data.byteLength;
    const items = splitBatch(data, batch.length).map((data, i) => ({
      data,
      key: batch[i]![0],
    }));
    const accepted = items.filter((item) => {
      if (item.data.byteLength > free) return false;
      free -= item.data.byteLength;
      return true;
    });
    await localWrite("tracks", budget(), accepted, [], signal);
    signal.throwIfAborted();
    completed += accepted.length;
    if (accepted.length < items.length) break;
    progress();
    if (offset < missing.length)
      await new Promise((resolve) => setTimeout(resolve, 50));
  }
  const after = new Set(await localKeys("tracks"));
  signal.throwIfAborted();
  completed = [...rows.keys()].filter((k) => after.has(k)).length;
  progress();
  if (completed < rows.size) stats.sync += "，容量不足";
  if (catalog.entries.some((e) => !e.error && e.points > pointLimit))
    stats.sync += "，超大轨迹仍使用服务端";
  publish(catalog);
  if (preferences.experiment) {
    try {
      startOverview(catalog);
    } catch {
      stopOverview();
      stats.sync += "，本机概览不可用";
    }
  }
}
export function watchGeometry(status: OverviewStatus) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let retry = false;
  const stop = () => {
    retry = false;
    clearTimeout(timer);
    controller?.abort();
    current = undefined;
    restoring = undefined;
    publish();
    stopOverview();
    stats.sync = "已暂停同步";
  };
  const start = () => {
    stop();
    if (!budget() || typeof DecompressionStream === "undefined") {
      stats.sync = budget() ? "浏览器不支持轨迹缓存" : "已关闭轨迹缓存";
      return;
    }
    controller = new AbortController();
    const { signal } = controller;
    restoring = restoreCatalog(status, signal).catch(() => {
      /* Re-fetch missing or unreadable metadata. */
    });
    stats.sync = "等待后台同步";
    timer = setTimeout(() => {
      void synchronize(status, signal).catch((error: unknown) => {
        if (signal.aborted) return;
        retry = true;
        if (error instanceof DOMException) storageError();
        stats.sync = "同步未完成，缺失的轨迹将从服务端读取";
      });
    }, 350);
  };
  const reconnect = () => {
    if (retry) start();
  };
  window.addEventListener("online", reconnect);
  changes.addEventListener("sync", start);
  changes.addEventListener("stop", stop);
  start();
  return () => {
    window.removeEventListener("online", reconnect);
    changes.removeEventListener("sync", start);
    changes.removeEventListener("stop", stop);
    stop();
  };
}
export function cachedEntry(version: string, id: string) {
  return current?.version === version
    ? current.entries.find((e) => e.id === id)
    : undefined;
}
export async function localDetail(version: string, id: string) {
  stats.trackReads++;
  const catalog = current;
  const entry = cachedEntry(version, id);
  if (!catalog || !entry || entry.error || entry.points > pointLimit) return;
  try {
    const data = await readGeometry(catalog.archiveId, entry);
    if (data && catalog === current) {
      const geometry = detailGeometry(id, data);
      stats.trackHits++;
      return { version, crs: "wgs84" as const, entry, geometry };
    }
  } catch {
    void localWrite(
      "tracks",
      budget(),
      [],
      [objectKey(catalog.archiveId, entry)],
    ).catch(storageError);
  }
}

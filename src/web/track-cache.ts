import { pointLimit, type GeometryCatalog } from "../shared/packed.js";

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
import { localRead, localWrite } from "./local-store.js";
import { syncSamples, prioritizeSamples } from "./sample-sync.js";
import { runSampleTask } from "./sample-tasks.js";
import { startOverview, stopOverview } from "./local-overview.js";

let current: GeometryCatalog | undefined;
const budget = () => preferences.tracks * MiB;
const catalogKey = (version: string) => "catalog-v2/" + version;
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
  await syncSamples(catalog, catalogKey(version), budget(), signal);
  signal.throwIfAborted();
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
export function sampleSource(entry: OverviewEntry) {
  const row = current?.entries.find(
    (e) => e.id === entry.id && e.sha256 === entry.sha256,
  );
  if (
    current &&
    row?.sampling &&
    !row.error &&
    row.sampling.points <= pointLimit
  ) {
    prioritizeSamples(row.sha256);
    return { archive: current.archiveId, entry: row };
  }
}
export async function localDetail(
  version: string,
  id: string,
  signal?: AbortSignal,
) {
  stats.trackReads++;
  const catalog = current;
  const entry = cachedEntry(version, id);
  if (!catalog || !entry || entry.error || entry.points > pointLimit) return;
  try {
    prioritizeSamples(entry.sha256);
    const geometry = await runSampleTask(
      { op: "geometry", archive: catalog.archiveId, entry },
      signal,
    );
    if (geometry && catalog === current) {
      stats.trackHits++;
      return { version, crs: "wgs84" as const, entry, geometry };
    }
  } catch {
    signal?.throwIfAborted();
    if (current === catalog)
      stats.sync = "采样读取失败，将使用服务端，可重新同步轨迹";
  }
}

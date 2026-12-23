import { overviewById } from "../../shared/overview.js";
import { pointLimit, type GeometryCatalog } from "../../shared/packed.js";
import type { OverviewEntry, OverviewStatus } from "../../shared/overview.js";
import {
  preferences,
  MiB,
  changes,
  stats,
  storageError,
} from "./cache-options.js";
import { onSampleDamage } from "./sample-store.js";
import { syncSamples, prioritizeSamples } from "./sample-sync.js";
import { runSampleTask } from "./sample-tasks.js";
import { startOverview, stopOverview } from "../overview/local-overview.js";
import { matchesCatalog } from "./catalog.js";
import {
  catalogKey,
  restoreCatalog,
  downloadCatalog,
} from "./catalog-store.js";

let current: GeometryCatalog | undefined;
const budget = () => preferences.tracks * MiB;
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
export function currentCatalog(status?: OverviewStatus) {
  return matchesCatalog(current, status) ? current : undefined;
}
let restoring: Promise<GeometryCatalog | undefined> | undefined;
// A cold browser must not wait for the catalog download to show the first page.
export async function waitForCachedCatalog() {
  if (!restoring || current) return;
  await Promise.race([
    restoring,
    new Promise((resolve) => setTimeout(resolve, 150)),
  ]);
}

async function getCatalog(status: OverviewStatus, signal: AbortSignal) {
  const previous = await restoring;
  signal.throwIfAborted();
  if (matchesCatalog(current, status)) return current;
  return downloadCatalog(status, previous, signal, budget);
}
async function synchronize(status: OverviewStatus, signal: AbortSignal) {
  stats.sync = "正在检查轨迹版本";
  const catalog = await getCatalog(status, signal);
  signal.throwIfAborted();
  // After a delta download the resolved promise still owns the old snapshot.
  restoring = undefined;
  current = catalog;
  await syncSamples(catalog, catalogKey(status), budget(), signal);
  signal.throwIfAborted();
  publish(catalog);
  startTiles(catalog);
}
function startTiles(catalog: GeometryCatalog) {
  if (!preferences.experiment) return;
  try {
    startOverview(catalog);
  } catch {
    stopOverview();
    stats.sync += "，本机概览不可用";
  }
}
export function watchGeometry(status: OverviewStatus) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let retry = false;
  let running = false;
  let repair = false;
  const attempts = new Set<string>();
  const schedule = (signal: AbortSignal) => {
    clearTimeout(timer);
    timer = setTimeout(async () => {
      if (signal.aborted) return;
      running = true;
      repair = false;
      try {
        await synchronize(status, signal);
        retry = false;
      } catch (error) {
        if (signal.aborted) return;
        retry = true;
        if (error instanceof DOMException) storageError();
        stats.sync = "同步未完成，缺失的轨迹将从服务端读取";
      } finally {
        if (!signal.aborted) {
          running = false;
          if (repair) schedule(signal);
        }
      }
    }, 350);
  };
  const unsubscribe = onSampleDamage((archive, sha) => {
    const signal = controller?.signal;
    if (
      !signal ||
      signal.aborted ||
      !current ||
      archive !== current.archiveId ||
      attempts.has(sha) ||
      !current.entries.some((e) => e.sha256 === sha)
    )
      return;
    // Coalesce concurrent readers and allow one automatic retry per sample
    // per sync cycle. A permanently bad source must not start a download loop.
    attempts.add(sha);
    prioritizeSamples(sha);
    repair = true;
    stats.sync = "检测到采样损坏，正在自动修复";
    if (!running) schedule(signal);
  });
  const stop = () => {
    retry = false;
    running = false;
    repair = false;
    attempts.clear();
    stats.progress = undefined;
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
    restoring = restoreCatalog(status, signal)
      .then((data) => {
        signal.throwIfAborted();
        if (matchesCatalog(data, status)) {
          current = data;
          startTiles(data);
        }
        return data;
      })
      .catch(() => {
        /* Re-fetch missing or unreadable metadata. */
        return undefined;
      });
    stats.sync = "等待后台同步";
    schedule(signal);
  };
  const reconnect = () => {
    if (retry) start();
  };
  window.addEventListener("online", reconnect);
  changes.addEventListener("sync", start);
  changes.addEventListener("stop", stop);
  start();
  return () => {
    unsubscribe?.();
    window.removeEventListener("online", reconnect);
    changes.removeEventListener("sync", start);
    changes.removeEventListener("stop", stop);
    stop();
  };
}
export function cachedEntry(version: string, id: string) {
  return current?.version === version
    ? overviewById(current.entries).get(id)
    : undefined;
}
export function sampleSource(entry: OverviewEntry) {
  prioritizeSamples(entry.sha256);
  const row = current && overviewById(current.entries).get(entry.id);
  if (
    current &&
    row?.sampling &&
    row.sha256 === entry.sha256 &&
    !row.error &&
    row.sampling.points <= pointLimit
  ) {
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

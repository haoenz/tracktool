import {
  batchLimit,
  pointLimit,
  splitBatch,
  type GeometryCatalog,
} from "../shared/packed.js";
import { detailGeometry } from "../shared/overview-geometry.js";
import type { OverviewEntry } from "../shared/overview.js";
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
async function getCatalog(version: string, signal: AbortSignal) {
  const key = catalogKey(version);
  const cached = await localRead("tracks", key);
  if (cached) {
    try {
      const catalog = JSON.parse(
        new TextDecoder().decode(cached.data),
      ) as GeometryCatalog;
      if (catalog.version === version && Array.isArray(catalog.entries))
        return catalog;
    } catch {
      /* Replace unreadable metadata from the server. */
    }
  }
  const data = await (
    await request("/api/overview/catalog?version=" + version, undefined, signal)
  ).arrayBuffer();
  const catalog = JSON.parse(new TextDecoder().decode(data)) as GeometryCatalog;
  if (catalog.version !== version) throw new Error("概览版本不匹配");
  await localWrite("tracks", budget(), [{ key, data }], [], signal);
  return catalog;
}
async function synchronize(version: string, signal: AbortSignal) {
  stats.sync = "正在检查轨迹版本";
  const catalog = await getCatalog(version, signal);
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
  if (preferences.experiment) {
    try {
      startOverview(catalog);
    } catch {
      stopOverview();
      stats.sync += "，本机概览不可用";
    }
  }
}
export function watchGeometry(version: string) {
  let controller: AbortController | undefined;
  let timer: ReturnType<typeof setTimeout>;
  let retry = false;
  const stop = () => {
    retry = false;
    clearTimeout(timer);
    controller?.abort();
    current = undefined;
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
    stats.sync = "等待后台同步";
    timer = setTimeout(() => {
      void synchronize(version, signal).catch((error: unknown) => {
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

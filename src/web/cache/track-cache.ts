import {
  snapshotInput,
  pointLimit,
  type GeometryCatalog,
} from "../../shared/packed.js";

import { z } from "zod";
import {
  OverviewCrs,
  OverviewExtentSchema,
  OverviewEntry,
  OverviewVersion,
  type OverviewStatus,
} from "../../shared/overview.js";
import { request } from "../api/api.js";
import {
  preferences,
  MiB,
  changes,
  stats,
  storageError,
} from "./cache-options.js";
import { localRead, localWrite } from "./local-store.js";
import { contentHash, onSampleDamage } from "./sample-store.js";
import { syncSamples, prioritizeSamples } from "./sample-sync.js";
import { runSampleTask } from "./sample-tasks.js";
import { startOverview, stopOverview } from "../overview/local-overview.js";

let current: GeometryCatalog | undefined;
const budget = () => preferences.tracks * MiB;
const catalogKey = (status: OverviewStatus) => "catalog-v4/" + status.archiveId;
const catalogSchema = z.object({
  version: OverviewVersion,
  snapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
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
function parseCatalog(data: unknown): GeometryCatalog {
  const catalog = catalogSchema.parse(data);
  if (
    new Set(catalog.entries.map((e) => e.id)).size !== catalog.entries.length ||
    catalog.entries.some(
      (e) => !e.error && !Object.hasOwn(catalog.fragments, e.id),
    )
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
    catalog.snapshot === status.snapshot &&
    catalog.archiveId === status.archiveId &&
    catalog.crs === status.crs &&
    catalog.entries.length === status.summary?.entries
  );
}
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
async function restoreCatalog(status: OverviewStatus, signal: AbortSignal) {
  const cached = await localRead("tracks", catalogKey(status));
  if (!cached || signal.aborted) return;
  if (cached.checksum && (await contentHash(cached.data)) !== cached.checksum)
    return;
  signal.throwIfAborted();
  const data = parseCatalog(JSON.parse(new TextDecoder().decode(cached.data)));
  if (matchesCatalog(data, status)) {
    current = data;
    startTiles(data);
  }
  return data;
}
async function getCatalog(status: OverviewStatus, signal: AbortSignal) {
  const previous = await restoring;
  signal.throwIfAborted();
  if (matchesCatalog(current, status)) return current;
  const base =
    previous &&
    previous.version !== status.version &&
    previous.archiveId === status.archiveId
      ? previous
      : undefined;
  const url = "/api/overview/catalog?version=" + status.version;
  async function fetchCatalog(base?: GeometryCatalog) {
    const query = base?.snapshot
      ? "&base=" + base.version + "&since=" + base.snapshot
      : "";
    const response: unknown = await (
      await request(url + query, undefined, signal)
    ).json();
    if (
      !base ||
      !response ||
      typeof response !== "object" ||
      !("base" in response)
    )
      return parseCatalog(response);
    if (response.base !== base.version)
      throw new Error("轨迹目录基准版本不匹配");
    if (!("upserts" in response)) {
      if (base.snapshot !== status.snapshot || base.crs === status.crs)
        throw new Error("轨迹目录基准内容不匹配");
      return parseCatalog({ ...response, entries: base.entries });
    }
    const patch = catalogSchema
      .omit({ entries: true })
      .extend({
        since: z.literal(base.snapshot!),
        removed: z.array(z.string()),
        upserts: z.array(
          z.object({
            at: z.number().int().nonnegative(),
            entry: OverviewEntry,
          }),
        ),
      })
      .parse(response);
    const changed = new Set([
      ...patch.removed,
      ...patch.upserts.map((u) => u.entry.id),
    ]);
    const entries = base.entries.filter((e) => !changed.has(e.id));
    const fragments = { ...base.fragments };
    for (const id of changed) delete fragments[id];
    // Updated positions are relative to the final, ordered snapshot.
    const result: OverviewEntry[] = [];
    let offset = 0;
    for (const { at, entry } of patch.upserts) {
      if (at < result.length || at - result.length > entries.length - offset)
        throw new Error("轨迹目录增量位置无效");
      while (result.length < at) result.push(entries[offset++]!);
      result.push(entry);
    }
    const merged = parseCatalog({
      ...patch,
      entries: result.concat(entries.slice(offset)),
      fragments: { ...fragments, ...patch.fragments },
    });
    if (
      globalThis.crypto?.subtle &&
      (await contentHash(
        new TextEncoder().encode(
          snapshotInput(merged.archiveId, merged.entries),
        ).buffer,
      )) !== merged.snapshot
    )
      throw new Error("轨迹目录增量校验失败");
    return merged;
  }
  let catalog: GeometryCatalog;
  try {
    catalog = await fetchCatalog(base);
    if (!matchesCatalog(catalog, status))
      throw new Error("轨迹目录增量版本不符");
  } catch (error) {
    if (!base || signal.aborted) throw error;
    catalog = await fetchCatalog();
  }
  if (!matchesCatalog(catalog, status))
    throw new Error("轨迹目录与当前版本不符");
  const data = new TextEncoder().encode(JSON.stringify(catalog)).buffer;
  await localWrite(
    "tracks",
    budget(),
    [{ key: catalogKey(status), data, checksum: await contentHash(data) }],
    [],
    signal,
  );
  return catalog;
}
async function synchronize(status: OverviewStatus, signal: AbortSignal) {
  stats.sync = "正在检查轨迹版本";
  const catalog = await getCatalog(status, signal);
  signal.throwIfAborted();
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
    restoring = restoreCatalog(status, signal).catch(() => {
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
    ? current.entries.find((e) => e.id === id)
    : undefined;
}
export function sampleSource(entry: OverviewEntry) {
  prioritizeSamples(entry.sha256);
  const row = current?.entries.find(
    (e) => e.id === entry.id && e.sha256 === entry.sha256,
  );
  if (
    current &&
    row?.sampling &&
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

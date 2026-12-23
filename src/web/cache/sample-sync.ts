import { z } from "zod";
import type { GeometryCatalog } from "../../shared/packed.js";
import { pointLimit, splitBatch } from "../../shared/packed.js";
import {
  maxSampleBytes,
  sampleIndexPoints,
  sampleBatchLimit,
  sampleVersion,
  sampleChunkBytes,
} from "../../shared/sample-codec.js";
import { api, request } from "../api/api.js";
import { stats } from "./cache-options.js";
import {
  localKeys,
  localReferences,
  localWrite,
  localSize,
  type CacheItem,
} from "./local-store.js";
import {
  analysisPrefix,
  samplesKey,
  refPrefix,
  refKey,
  verifySamples,
} from "./sample-store.js";
const descriptors = z.array(
  z
    .object({
      checksum: z.string().regex(/^[a-f0-9]{64}$/),
      hash: z.string().regex(/^[a-f0-9]{64}$/),
      bytes: z.number().int().positive().max(maxSampleBytes),
    })
    .nullable(),
);
let priority = "";
export function prioritizeSamples(sha: string) {
  priority = sha;
}

export async function syncSamples(
  catalog: GeometryCatalog,
  catalogKey: string,
  budget: number,
  signal: AbortSignal,
  retryAfterCleanup = true,
): Promise<void> {
  const { version, archiveId, entries } = catalog;
  const keys = new Set(await localKeys("tracks"));
  const refs = await localReferences(refPrefix(archiveId));
  signal.throwIfAborted();
  const keep = new Set([catalogKey]);
  const derived = analysisPrefix(archiveId);
  const rows = new Map(
    entries
      .filter((e) => !e.error && e.sampling && e.sampling.points <= pointLimit)
      .map((e) => [e.sha256, e]),
  );
  const missing = new Map(rows);
  for (const sha of rows.keys()) {
    const hash = refs.get(sha);
    if (hash && keys.has(samplesKey(archiveId, hash))) {
      keep.add(refKey(archiveId, sha));
      keep.add(samplesKey(archiveId, hash));
      missing.delete(sha);
    }
  }
  let completed = rows.size - missing.size;
  const progress = () => {
    stats.progress = { completed, total: rows.size };
    stats.sync = `已缓存 ${completed} / ${rows.size} 份轨迹采样`;
  };
  progress();
  // Retain previous content until the new references are resolved: changing
  // tags changes the XML hash, but should not trigger a sample download.
  const retired = [...keys].filter(
    (k) =>
      !k.startsWith(derived) &&
      !k.startsWith(samplesKey(archiveId, "")) &&
      !keep.has(k),
  );
  if (retired.length) {
    await localWrite("tracks", budget, [], retired, signal);
    for (const k of retired) keys.delete(k);
  }
  let free = budget - (await localSize("tracks"));
  let pendingBytes = 0;
  let skipped = 0;
  while (missing.size) {
    signal.throwIfAborted();
    const batch = [];
    let points = 0;
    const selected = missing.get(priority);
    if (selected) {
      batch.push(selected);
      missing.delete(priority);
      points += selected.sampling!.points;
    }
    for (const [sha, row] of missing) {
      if (
        batch.length >= sampleBatchLimit ||
        points + row.sampling!.points > sampleIndexPoints
      )
        break;
      batch.push(row);
      missing.delete(sha);
      points += row.sampling!.points;
    }
    const ids = batch.map((e) => e.id);
    const index = descriptors
      .length(ids.length)
      .parse(
        await api<unknown>(
          "/api/overview/samples",
          { version, ids, index: true, codec: sampleVersion },
          signal,
        ),
      );
    const links: CacheItem[] = [];
    type Download = {
      id: string;
      sha: string;
      points: number;
      hash: string;
      checksum: string;
      bytes: number;
      links: CacheItem[];
    };
    const downloads = new Map<string, Download>();
    for (const [i, descriptor] of index.entries()) {
      if (!descriptor) {
        skipped++;
        continue;
      }
      const { hash, bytes } = descriptor,
        row = batch[i]!;
      const key = samplesKey(archiveId, hash);
      const needed = !keys.has(key) && !downloads.has(key);
      const charge = 64 + (needed ? bytes : 0);
      if (free < charge) {
        pendingBytes += charge;
        continue;
      }
      free -= charge;
      if (needed)
        downloads.set(key, {
          ...descriptor,
          id: row.id,
          sha: row.sha256,
          points: row.sampling!.points,
          links: [],
        });
      const link = refKey(archiveId, row.sha256);
      (downloads.get(key)?.links ?? links).push({
        key: link,
        data: new TextEncoder().encode(hash).buffer,
      });
      keep.add(key);
      keep.add(link);
    }
    async function store(items: CacheItem[], count: number) {
      if (!items.length) return;
      await localWrite("tracks", budget, items, [], signal);
      signal.throwIfAborted();
      for (const item of items) keys.add(item.key);
      completed += count;
      progress();
    }
    await store(links, links.length);
    const remaining = [...downloads.values()];
    const controller = new AbortController();
    const chunkSignal = AbortSignal.any([controller.signal, signal]);
    async function download() {
      while (remaining.length) {
        chunkSignal.throwIfAborted();
        const selected = remaining.findIndex((d) => d.sha === priority);
        if (selected > 0) remaining.unshift(...remaining.splice(selected, 1));
        let bytes = 0,
          points = 0,
          count = 0;
        for (const next of remaining) {
          if (
            count &&
            (bytes + next.bytes + 4 > sampleChunkBytes ||
              points + next.points > pointLimit)
          )
            break;
          bytes += next.bytes + 4;
          points += next.points;
          count++;
        }
        const requested = remaining.splice(0, count);
        const res = await request(
          "/api/overview/samples",
          { version, codec: sampleVersion, ids: requested.map((d) => d.id) },
          chunkSignal,
        );
        const data = await res.arrayBuffer();
        stats.packedBytes += data.byteLength;
        const members = splitBatch(data, requested.length);
        const items: CacheItem[] = [];
        await Promise.all(
          members.map(async (data, i) => {
            const { hash, checksum, bytes, links } = requested[i]!;
            if (data.byteLength !== bytes) throw new Error("采样长度不匹配");
            await verifySamples(data, checksum);
            items.push({ key: samplesKey(archiveId, hash), data }, ...links);
          }),
        );
        chunkSignal.throwIfAborted();
        // Each transaction is independently resumable, including all aliases.
        await store(items, items.length - requested.length);
      }
    }
    const jobs = Array.from({ length: Math.min(3, remaining.length) }, () =>
      download(),
    );
    try {
      await Promise.all(jobs);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(jobs);
      throw error;
    }
  }
  // Keep computations across metadata edits. Reclaim them first if the
  // archive grows past the device budget, then retry missing samples once.
  if (!pendingBytes) {
    for (const key of keys) {
      if (!key.startsWith(derived)) continue;
      const hash = key.slice(derived.length).split("/")[0]!;
      if (keep.has(samplesKey(archiveId, hash))) keep.add(key);
    }
  }
  const obsolete = [...keys].filter((key) => !keep.has(key));
  if (obsolete.length) await localWrite("tracks", budget, [], obsolete, signal);
  signal.throwIfAborted();
  if (pendingBytes && obsolete.length && retryAfterCleanup)
    return syncSamples(catalog, catalogKey, budget, signal, false);
  if (pendingBytes) stats.sync += "，容量不足";
  if (
    skipped ||
    entries.some(
      (e) => !e.error && (!e.sampling || e.sampling.points > pointLimit),
    )
  )
    stats.sync += "，部分轨迹使用服务端";
}

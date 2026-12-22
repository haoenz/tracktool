import { statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { AppError, checkCancelled } from "../../domain/errors.js";
import { OVERVIEW_TILING } from "../../domain/overview.js";
import type {
  OverviewCrs,
  OverviewProgress,
  OverviewStatus,
  CurrentOverviewDetail,
} from "../../shared/overview.js";
import type { SampleBatch } from "./samples.js";
import { OverviewCache } from "./cache.js";
import { OverviewWorker } from "./rpc.js";
import {
  fingerprint,
  generation,
  overviewTileKey,
  readStamp,
  tileFragments,
} from "./files.js";
import { LIMITS, type Manifest, type SourceStamp } from "./types.js";

const message = (e: unknown) =>
  e instanceof AppError
    ? e.message
    : "无法准备轨迹库概览，请检查后台配置或重试";
export class OverviewService {
  readonly cache: OverviewCache;
  private renderer = new OverviewWorker();
  private packer = new OverviewWorker();
  private details = new OverviewWorker();
  private builder?: OverviewWorker;
  private initialized: Promise<void>;
  private wanted = new Set<OverviewCrs>();
  private failures = new Map<
    OverviewCrs,
    { fingerprint: string; message: string }
  >();
  private forced = new Set<OverviewCrs>();
  private pending = new Map<string, Promise<Buffer>>();
  private building?: {
    crs: OverviewCrs;
    fingerprint: string;
    abort: AbortController;
    progress?: OverviewProgress;
    done: Promise<void>;
  };
  private stamp?: SourceStamp;
  private stampAt = 0;
  private sourceError?: string;
  private closed = false;
  private timer: ReturnType<typeof setInterval>;
  constructor(
    readonly source: string,
    root: string,
    private options: {
      pollMs?: number;
      diskBytes?: number;
      buildBytes?: number;
      indexTiles?: number;
    } = {},
  ) {
    this.cache = new OverviewCache(root, options.diskBytes);
    this.initialized = this.cache.prepare();
    void this.initialized.catch(() => {});
    this.timer = setInterval(() => {
      if (this.wanted.size || this.building) void this.sync().catch(() => {});
    }, options.pollMs ?? 2000);
    this.timer.unref();
  }
  private signature?: string;
  private refreshStamp() {
    // Use inode and nanosecond metadata as a cheap invalidation hint only.
    const signature = [this.source, this.source + "-wal"]
      .map((file) => {
        const s = statSync(file, { bigint: true, throwIfNoEntry: false });
        return s && [s.dev, s.ino, s.size, s.ctimeNs].join("/");
      })
      .join("|");
    if (!this.stamp || signature !== this.signature) {
      this.stamp = readStamp(this.source);
      this.signature = signature;
    }
    this.stampAt = Date.now();
    return this.stamp;
  }
  private async sync() {
    await this.initialized;
    if (this.closed) return;
    try {
      this.stamp = this.refreshStamp();
      this.sourceError = undefined;
    } catch (e) {
      this.sourceError = message(e);
      this.building?.abort.abort();
      return;
    }
    if (
      this.building &&
      this.building.fingerprint !== fingerprint(this.stamp, this.building.crs)
    )
      this.building.abort.abort();
    if (this.building) return;
    for (const crs of this.wanted) {
      const fp = fingerprint(this.stamp, crs);
      if (
        (!this.forced.has(crs) &&
          this.cache.current.get(crs)?.fingerprint === fp) ||
        this.failures.get(crs)?.fingerprint === fp
      ) {
        // A later status poll requests a fresh build for the active CRS.
        this.wanted.delete(crs);
        continue;
      }
      const job = {
        crs,
        fingerprint: fp,
        abort: new AbortController(),
        done: Promise.resolve(),
      };
      this.failures.delete(crs);
      this.building = job;
      job.done = this.build(crs, this.stamp, fp, job.abort.signal).finally(
        () => {
          if (this.building === job) this.building = undefined;
          if (!this.closed) void this.sync().catch(() => {});
        },
      );
      break;
    }
  }
  private async build(
    crs: OverviewCrs,
    stamp: SourceStamp,
    fp: string,
    signal: AbortSignal,
  ) {
    let manifest: Manifest | undefined;
    try {
      const budget = this.options.buildBytes ?? LIMITS.buildBytes;
      const previous = this.forced.has(crs)
        ? undefined
        : this.cache.current.get(crs);
      const sibling = this.cache.current.get(
        crs === "gcj02" ? "wgs84" : "gcj02",
      );
      await this.cache.exclusive(async () => {
        await this.cache.room(budget);
        this.cache.reserved = budget;
      });
      checkCancelled(signal);
      const worker = new OverviewWorker((p) => {
        if (this.building?.fingerprint === fp) this.building.progress = p;
      });
      this.builder = worker;
      manifest = await worker.call<Manifest>(
        {
          op: "build",
          request: {
            source: this.source,
            root: this.cache.root,
            crs,
            fingerprint: fp,
            stamp,
            budget,
            siblingVersion:
              !this.forced.has(crs) &&
              sibling &&
              sibling.fingerprint === fingerprint(stamp, sibling.crs)
                ? sibling.version
                : undefined,
            previousVersion:
              previous?.archiveId === stamp.archiveId
                ? previous.version
                : undefined,
          },
        },
        signal,
      );
      // A full rebuild checks the world tile. Incremental publication can
      // reuse validated fragments without reading the entire library again.
      let world: { key: string; bytes: Buffer } | undefined;
      if (!previous || previous.archiveId !== stamp.archiveId) {
        const fragments = tileFragments(manifest, 0, 0, 0);
        const first = await worker.call<Uint8Array>(
          {
            op: "tile",
            root: this.cache.root,
            z: 0,
            x: 0,
            y: 0,
            fragments,
            indexTiles: this.options.indexTiles ?? LIMITS.indexTiles,
          },
          signal,
        );
        world = {
          key: overviewTileKey(fragments, 0, 0, 0),
          bytes: Buffer.from(first),
        };
      }
      checkCancelled(signal);
      if (fingerprint(readStamp(this.source), crs) !== fp)
        throw new AppError("CANCELLED", "轨迹库已更新");
      await this.cache.publish(manifest);
      if (world) await this.cache.saveTile(world.key, world.bytes);
      this.failures.delete(crs);
      this.forced.delete(crs);
    } catch (e) {
      if (!(e instanceof AppError && e.code === "CANCELLED"))
        this.failures.set(crs, { fingerprint: fp, message: message(e) });
      if (manifest && this.cache.current.get(crs)?.version !== manifest.version)
        await rm(generation(this.cache.root, manifest.version), {
          recursive: true,
          force: true,
        });
    } finally {
      await this.builder?.close();
      this.builder = undefined;
      await this.cache
        .exclusive(async () => {
          this.cache.reserved = 0;
          const { readdir } = await import("node:fs/promises");
          const { default: path } = await import("node:path");
          for (const name of await readdir(this.cache.root))
            if (name.startsWith("staging-"))
              await rm(path.join(this.cache.root, name), {
                recursive: true,
                force: true,
              });
          if (
            !manifest ||
            this.cache.current.get(crs)?.version !== manifest.version
          )
            await this.cache.prune();
        })
        .catch(() => {});
    }
  }
  async status(crs: OverviewCrs): Promise<OverviewStatus> {
    this.wanted.add(crs);
    try {
      await this.sync();
    } catch (e) {
      this.sourceError = message(e);
    }
    const current = this.cache.current.get(crs);
    const usable =
      current && (!this.stamp || current.archiveId === this.stamp.archiveId)
        ? current
        : undefined;
    const error = this.sourceError ?? this.failures.get(crs)?.message;
    return {
      state: error ? "error" : usable ? "ready" : "building",
      crs,
      updating:
        !!this.building ||
        (!!this.stamp &&
          usable?.fingerprint !== fingerprint(this.stamp, crs) &&
          !error),
      version: usable?.version ?? null,
      archiveId: usable?.archiveId,
      snapshot: usable?.snapshot,
      revision: usable?.revision,
      bounds: usable?.bounds,
      summary: usable?.summary,
      progress: this.building?.crs === crs ? this.building.progress : undefined,
      error,
      tiles: usable
        ? `/api/overview/tiles/${usable.version}/{z}/{x}/{y}.pbf`
        : undefined,
      maxZoom: OVERVIEW_TILING.maxZoom,
    };
  }
  async retry(crs: OverviewCrs) {
    await this.initialized;
    this.failures.delete(crs);
    // A retry also repairs corrupt artifacts even when the library revision is unchanged.
    this.forced.add(crs);
    return this.status(crs);
  }
  async manifest(version: string) {
    await this.initialized;
    // Tile URLs can be requested immediately after restart, before status polling.
    // Re-open the archive at most once per second instead of per tile request.
    if (!this.stamp || Date.now() - this.stampAt > 1000) {
      this.refreshStamp();
    }
    const m = this.cache.manifests.get(version);
    if (!m || (this.stamp && m.archiveId !== this.stamp.archiveId))
      throw new AppError("USER_INPUT", "概览版本已过期，请刷新概览状态");
    return m;
  }
  async tile(
    version: string,
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
  ) {
    checkCancelled(signal);
    const manifest = await this.manifest(version);
    const fragments = tileFragments(manifest, z, x, y);
    const key = overviewTileKey(fragments, z, x, y);
    const cached = await this.cache.tile(key);
    if (cached) return cached;
    let pending = this.pending.get(key);
    if (!pending) {
      if (this.pending.size >= 64)
        throw new AppError("TOOL", "地图请求过多，请稍后重试");
      pending = (async () => {
        const r = await this.renderer.call<Uint8Array>({
          op: "tile",
          root: this.cache.root,
          z,
          x,
          y,
          fragments,
          indexTiles: this.options.indexTiles ?? LIMITS.indexTiles,
        });
        const bytes = Buffer.from(r);
        await this.cache.saveTile(key, bytes);
        return bytes;
      })()
        .catch((error: unknown) => {
          if (this.cache.current.get(manifest.crs)?.version === version)
            this.failures.set(manifest.crs, {
              fingerprint: manifest.fingerprint,
              message: message(error),
            });
          throw error;
        })
        .finally(() => this.pending.delete(key));
      this.pending.set(key, pending);
    }
    // One disconnected viewer must not cancel another viewer's identical tile.
    if (!signal) return pending;
    return new Promise<Buffer>((resolve, reject) => {
      const abort = () => reject(new AppError("CANCELLED", "地图请求已取消"));
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) abort();
      void pending
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", abort));
    });
  }
  currentDetail(id: string, signal?: AbortSignal) {
    return this.details.call<CurrentOverviewDetail>(
      { op: "current", source: this.source, id },
      signal,
    );
  }
  async samples(
    version: string,
    ids: string[],
    index: boolean,
    signal?: AbortSignal,
    codec: 1 | 2 = 1,
  ) {
    await this.manifest(version);
    const { payload, writes } = await this.packer.call<SampleBatch>(
      {
        op: "samples",
        source: this.source,
        root: this.cache.root,
        version,
        ids,
        index,
        codec,
      },
      signal,
    );
    await this.cache.saveSamples(writes).catch(() => {
      /* Memory and source remain usable on a full disk. */
    });
    return payload;
  }
  async packed(version: string, ids: string[], signal?: AbortSignal) {
    await this.manifest(version);
    return this.packer.call<Uint8Array>(
      { op: "packed", root: this.cache.root, version, ids },
      signal,
    );
  }
  async detail(version: string, id: string, signal?: AbortSignal) {
    await this.manifest(version);
    return this.details.call(
      { op: "detail", root: this.cache.root, version, id },
      signal,
    );
  }
  async selectionBounds(
    version: string,
    ids: string[] | undefined,
    showTunnels: boolean,
  ) {
    const manifest = await this.manifest(version);
    if (!ids) {
      const valid = manifest.entries.filter((e) => !e.error).map((e) => e.id);
      if (showTunnels) return { bounds: manifest.bounds, ids: valid };
      ids = valid;
    }
    if (manifest.summary.invalid) {
      const invalid = new Set(
        manifest.entries
          .filter((entry) => entry.error)
          .map((entry) => entry.id),
      );
      ids = ids.filter((id) => !invalid.has(id));
    }
    if (!ids.length) return { bounds: null, ids };
    const bounds = await this.details.call<
      [number, number, number, number] | null
    >({
      op: "bounds",
      root: this.cache.root,
      version,
      ids,
      showTunnels,
    });
    return { bounds, ids: bounds ? ids : [] };
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    this.building?.abort.abort();
    await this.building?.done;
    await this.renderer.close();
    await this.packer.close();
    await this.details.close();
    await this.builder?.close();
    await Promise.allSettled(this.pending.values());
    await this.initialized.catch(() => {});
    await this.cache.close();
  }
}

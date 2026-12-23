import type { TrackData } from "../../domain/trackdata.js";
import type { Decision, PreviewTag } from "./import-plan.js";
import type {
  ArchiveInput,
  ArchiveRequest,
  ArchiveResult,
} from "../../domain/archive.js";
import { Worker } from "node:worker_threads";
import type { MapStore } from "../../services/map-service.js";
import type { Catalog, CatalogSummary } from "../../shared/map.js";
import type { ErrorInfo } from "../../shared/contracts.js";
import type {
  ExportPreparation,
  CollectionSizeRequest,
  CollectionSizes,
} from "../../shared/collection-export.js";
import { AppError, checkCancelled } from "../../domain/errors.js";
import type { EditApply, TrackDetail } from "../../shared/track-edit.js";
import type { TaskLease } from "../../services/work-ports.js";
import type {
  RollbackApply,
  RollbackPreview,
} from "../../shared/archive-actions.js";
import type { EntrySnapshot } from "../../shared/track-edit.js";
import type { ArchiveStamp } from "./full-backup.js";
import type { trackDetail } from "./track-reader.js";
import type { PublishResult } from "./versions.js";
export type QueuedEdit = {
  stateFile: string;
  input: EditApply;
  lease: TaskLease;
};
type Request = {
  preparation?: ExportPreparation;
  selection?: CollectionSizeRequest;
  edit?: QueuedEdit;
  detail?: Parameters<typeof trackDetail>;
  operationId?: string;
  rollback?: RollbackApply;
  output?: string;
  cancelFlag?: Int32Array<SharedArrayBuffer>;
  op: string;
  request?: ArchiveRequest;
  push?: { entries: ArchiveInput[]; tags: PreviewTag[] };
  path?: string;
  name?: string;
  sha256?: string;
};
type Job = {
  id: number;
  request: Request;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  abort: () => void;
  timer?: ReturnType<typeof setTimeout>;
};
export class ArchiveClient implements MapStore {
  constructor(
    private readonly cacheDir?: string,
    readonly capacityMiB?: number,
  ) {}
  private worker?: Worker;
  private stopping?: Promise<number>;
  private active?: Job;
  private queue: Job[] = [];
  private serial = 0;
  private closed = false;
  private call<T>(request: Request, signal?: AbortSignal): Promise<T> {
    try {
      checkCancelled(signal);
      if (this.closed) throw new AppError("CANCELLED", "归档服务已关闭");
      if (this.queue.length >= 16) throw new AppError("TOOL", "归档队列已满");
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise<T>((resolve, reject) => {
      const job: Job = {
        id: ++this.serial,
        request,
        signal,
        resolve: (v) => resolve(v as T),
        reject,
        abort: () => {},
      };
      job.abort = () => {
        if (this.active === job) {
          // Let the transaction report which side of COMMIT won the race.
          if (job.request.cancelFlag) {
            Atomics.store(job.request.cancelFlag, 0, 1);
            return;
          }
          if (
            job.request.op === "write" &&
            job.request.request?.kind === "backup"
          ) {
            this.worker?.postMessage({ id: job.id, op: "cancel-export" });
            return;
          }
          const worker = this.worker;
          this.worker = undefined;
          this.finish(
            new AppError("CANCELLED", "操作已取消"),
            undefined,
            false,
          );
          this.stopping = worker?.terminate();
          void this.stopping?.finally(() => {
            this.stopping = undefined;
            this.drain();
          });
        } else {
          this.queue = this.queue.filter((j) => j !== job);
          signal?.removeEventListener("abort", job.abort);
          reject(new AppError("CANCELLED", "操作已取消"));
        }
      };
      signal?.addEventListener("abort", job.abort, { once: true });
      this.queue.push(job);
      this.drain();
    });
  }
  private drain() {
    if (this.closed || this.stopping || this.active || !this.queue.length)
      return;
    if (!this.worker) {
      // File workers must not inherit a caller's --input-type/eval/loader flags.
      const worker = new Worker(new URL("./worker.js", import.meta.url), {
        execArgv: [],
        workerData: { cacheDir: this.cacheDir, capacityMiB: this.capacityMiB },
      });
      this.worker = worker;
      worker.on(
        "message",
        (m: { id: number; result?: unknown; error?: ErrorInfo }) => {
          if (this.worker !== worker || m.id !== this.active?.id) return;
          this.finish(
            m.error
              ? Object.assign(new AppError(m.error.code, m.error.message), {
                  reason: m.error.reason,
                })
              : undefined,
            m.result,
          );
        },
      );
      const failed = () => {
        if (this.worker !== worker) return;
        this.worker = undefined;
        this.finish(new AppError("TOOL", "归档 worker 执行失败"));
      };
      worker.on("error", failed);
      worker.on("exit", failed);
    }
    this.active = this.queue.shift()!;
    const current = this.active;
    // High-ratio exports can take minutes; cooperative cancellation also reaps XZ children.
    if (
      current.request.op !== "edit-apply" &&
      current.request.request?.kind !== "backup"
    )
      current.timer = setTimeout(
        () => current.abort(),
        current.request.op === "collection-sizes" ||
          current.request.op === "prepare-export" ||
          current.request.request?.kind === "rebuild"
          ? 30 * 60_000
          : 120_000,
      );
    this.worker.postMessage({ id: current.id, ...current.request });
  }
  private finish(error?: unknown, value?: unknown, drain = true) {
    const job = this.active;
    if (!job) return;
    this.active = undefined;
    clearTimeout(job.timer);
    job.signal?.removeEventListener("abort", job.abort);
    if (error) job.reject(error);
    else job.resolve(value);
    if (drain) this.drain();
  }
  applyEdit(path: string, edit: QueuedEdit, signal: AbortSignal) {
    return this.call<PublishResult>({ op: "edit-apply", path, edit }, signal);
  }
  planPush(
    path: string,
    entries: ArchiveInput[],
    tags: PreviewTag[],
    signal: AbortSignal,
  ) {
    return this.call<Decision[]>(
      { op: "plan-push", path, push: { entries, tags } },
      signal,
    );
  }
  execute(request: ArchiveRequest, signal?: AbortSignal) {
    const cancelFlag =
      request.kind === "push" || request.kind === "rebuild"
        ? new Int32Array(new SharedArrayBuffer(4))
        : undefined;
    return this.call<ArchiveResult>(
      { op: "write", request, cancelFlag },
      signal,
    );
  }
  prepareExport(
    path: string,
    preparation: ExportPreparation,
    signal?: AbortSignal,
  ) {
    return this.call<void>(
      {
        op: "prepare-export",
        path,
        preparation,
        cancelFlag: new Int32Array(new SharedArrayBuffer(4)),
      },
      signal,
    );
  }
  collectionSizes(
    path: string,
    selection: CollectionSizeRequest,
    signal?: AbortSignal,
  ) {
    return this.call<CollectionSizes>(
      {
        op: "collection-sizes",
        path,
        selection,
        cancelFlag: new Int32Array(new SharedArrayBuffer(4)),
      },
      signal,
    );
  }
  catalog(path: string) {
    return this.call<Catalog>({ op: "catalog", path });
  }
  summary(path: string) {
    return this.call<CatalogSummary>({ op: "summary", path });
  }
  readBytes(path: string, name: string, signal?: AbortSignal) {
    return this.call<Uint8Array>({ op: "bytes", path, name }, signal);
  }
  readObject(path: string, sha256: string, signal?: AbortSignal) {
    return this.call<Uint8Array>({ op: "raw", path, sha256 }, signal);
  }
  trackDetail(
    path: string,
    entry: string,
    version?: string,
    presentation?: string,
    cursor?: number,
    signal?: AbortSignal,
  ) {
    return this.call<TrackDetail>(
      {
        op: "track-detail",
        detail: [path, entry, version, presentation, cursor],
      },
      signal,
    );
  }
  previewRollback(path: string, entryId: string, operationId: string) {
    return this.call<RollbackPreview>({
      op: "rollback-preview",
      path,
      name: entryId,
      operationId,
    });
  }
  applyRollback(path: string, rollback: RollbackApply) {
    return this.call<{ entry: EntrySnapshot }>({
      op: "rollback-apply",
      path,
      rollback,
    });
  }
  backupSnapshot(path: string, output: string) {
    return this.call<ArchiveStamp>({ op: "backup-snapshot", path, output });
  }
  readTrackData(path: string, name: string, signal?: AbortSignal) {
    return this.call<{ data: TrackData; sha256: string }>(
      { op: "track-data", path, name },
      signal,
    );
  }
  stats() {
    return this.call<{
      xml: number;
      indexHits: number;
      memoryHits: number;
      parses: number;
      opens: number;
    }>({ op: "stats" });
  }
  async close() {
    this.closed = true;
    for (const job of [...this.queue]) job.abort();
    if (
      (this.active?.request.request?.kind === "backup" ||
        this.active?.request.cancelFlag) &&
      this.worker
    ) {
      const worker = this.worker;
      const done = new Promise<void>((resolve) => {
        const complete = () => {
          worker.off("message", complete);
          worker.off("error", complete);
          worker.off("exit", complete);
          resolve();
        };
        worker.once("message", complete);
        worker.once("error", complete);
        worker.once("exit", complete);
      });
      this.active.abort();
      await done;
    }
    this.finish(new AppError("CANCELLED", "归档服务已关闭"), undefined, false);
    const worker = this.worker;
    this.worker = undefined;
    await worker?.terminate();
    await this.stopping;
  }
}

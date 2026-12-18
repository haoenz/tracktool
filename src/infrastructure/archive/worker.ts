import type { QueuedEdit } from "./client.js";
import { ArchiveWriter } from "./writer.js";
import { planPush, type PreviewTag } from "./import-plan.js";
import type { ArchiveInput, ArchiveRequest } from "../../domain/archive.js";
import { parentPort } from "node:worker_threads";
import { ArchiveStore } from "./store.js";
import { trackDetail } from "./track-reader.js";
import { applyRollback, previewRollback } from "./rollback.js";
import { readOnlyBackup } from "./full-backup.js";
import type { RollbackApply } from "../../shared/archive-actions.js";
import { AppError, errorInfo } from "../../domain/errors.js";
import { xmlStats } from "../xml/document.js";
import {
  databaseStats,
  enableSharedConnections,
  readTransaction,
  resetSharedConnections,
} from "./database.js";
// One message at a time: a single connection serves the whole worker.
enableSharedConnections();
const store = new ArchiveStore();
const writer = new ArchiveWriter();
const exportsInProgress = new Map<number, AbortController>();
parentPort!.on(
  "message",
  async (m: {
    id: number;
    op: string;
    request?: ArchiveRequest;
    push?: { entries: ArchiveInput[]; tags: PreviewTag[] };
    edit?: QueuedEdit;
    detail?: Parameters<typeof trackDetail>;
    operationId?: string;
    rollback?: RollbackApply;
    output?: string;
    cancelPush?: Int32Array<SharedArrayBuffer>;
    path: string;
    entries?: string[];
    name?: string;
    sha256?: string;
  }) => {
    if (m.op === "cancel-export") {
      exportsInProgress.get(m.id)?.abort();
      return;
    }
    const controller =
      m.op === "write" && m.request?.kind === "backup"
        ? new AbortController()
        : undefined;
    if (controller) exportsInProgress.set(m.id, controller);
    try {
      let result: unknown;
      switch (m.op) {
        case "edit-apply": {
          const { EditPreviews } = await import("./edit-previews.js");
          const { stateFile, input, lease } = m.edit!;
          const previews = new EditPreviews(stateFile, undefined, true);
          try {
            result = previews.apply(m.path, input, undefined, lease);
          } finally {
            previews.close();
          }
          break;
        }
        case "bytes":
          result = store.readBytes(m.path, m.name!);
          break;
        case "raw":
          result = store.readObject(m.path, m.sha256!);
          break;
        case "track-data":
          result = await store.readTrackData(m.path, m.name!);
          break;
        case "track-detail":
          result = trackDetail(...m.detail!);
          break;
        case "rollback-preview":
          result = previewRollback(m.path, m.name!, m.operationId!);
          break;
        case "rollback-apply":
          result = applyRollback(m.path, m.rollback!);
          break;
        case "backup-snapshot":
          result = await readOnlyBackup(m.path, m.output!);
          break;
        case "plan-push": {
          const { entries, tags } = m.push!;
          result = readTransaction(m.path, (db) =>
            planPush(db, entries, undefined, tags),
          );
          break;
        }
        case "write":
          if (m.request?.kind === "push" && m.cancelPush) {
            const flag = m.cancelPush;
            result = await writer.push(m.request, () => {
              if (Atomics.load(flag, 0))
                throw new AppError("CANCELLED", "操作已取消");
            });
          } else result = await writer.execute(m.request!, controller?.signal);
          break;
        case "catalog":
          result = store.catalog(m.path);
          break;
        case "summary":
          result = store.summary(m.path);
          break;
        case "stats":
          result = {
            ...store.stats,
            parses: xmlStats.parses,
            opens: databaseStats.opens,
          };
          break;
        default:
          throw new Error("Unknown archive operation");
      }
      parentPort!.postMessage({ id: m.id, result });
    } catch (error) {
      parentPort!.postMessage({ id: m.id, error: errorInfo(error) });
    } finally {
      exportsInProgress.delete(m.id);
      // Restores and inits may replace the database file under the session.
      if (
        m.op === "write" ||
        m.op === "edit-apply" ||
        m.op === "rollback-apply"
      )
        resetSharedConnections();
    }
  },
);

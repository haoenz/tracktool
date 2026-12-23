import { existsSync, lstatSync } from "node:fs";
import type {
  ArchiveRequest,
  ArchiveResult,
  ArchiveStatus,
} from "../../domain/archive.js";
import { AppError, checkCancelled } from "../../domain/errors.js";
import type { XmlPort } from "../../services/ports.js";
import type { ExportOptions } from "../../shared/export-format.js";
import { XmlWorkers } from "../xml/client.js";
import { rebuild } from "./collections.js";
import { schemaVersion, transaction } from "./database.js";
import { deleteEntry, previewDeletion } from "./deletion.js";
import { downloadFile } from "./download.js";
import { fullBackup, restoreBackup } from "./full-backup.js";
import { withCheckedVersion } from "./verify-samples.js";
import { readZip } from "./zip.js";
import type { FaultHook } from "./writes/faults.js";
import { initializeArchive } from "./writes/initialize.js";
import { recoverFiles } from "./writes/recover.js";
import { pushEntries } from "./writes/push.js";
import { exportArchive } from "./writes/export.js";

export type { FaultPoint, FaultHook } from "./writes/faults.js";
export { addVersionedEntry as addEntry } from "./versions.js";
export class ArchiveWriter {
  constructor(
    private readonly xml: XmlPort = new XmlWorkers(1, 0),
    private readonly fault: FaultHook = () => {},
    private readonly cacheDir?: string,
    private readonly capacityMiB?: number,
  ) {}
  async execute(
    request: ArchiveRequest,
    signal?: AbortSignal,
  ): Promise<ArchiveResult> {
    switch (request.kind) {
      case "init":
        if (request.preview) {
          if (request.zip)
            await readZip(request.zip, (name, bytes) => {
              checkCancelled(signal);
              withCheckedVersion(
                name,
                bytes,
                () => undefined,
                () => undefined,
              );
            });
          return { message: "归档预检通过" };
        }
        return this.init(request.directory, request.zip);
      case "status":
        return {
          message: "Archive status",
          status: this.status(request.database),
        };
      case "full-backup":
        return fullBackup(request.database, request.output, this.fault);
      case "restore-backup":
        return restoreBackup(request.backup, request.directory, this.fault);
      case "recover":
        return {
          message: "Recovery completed",
          count: await this.recover(request.database),
        };
      case "backup":
        return this.backup(
          request.database,
          request.output,
          request.entries,
          request.temporary,
          request.exportOptions,
          signal,
        );
      case "rebuild":
        return rebuild(request);
      case "push":
        return this.push(request, () => checkCancelled(signal));
      case "download":
        return downloadFile(
          request.database,
          request,
          request.output,
          request.preview,
        );
      case "delete-preview":
        return {
          message: "Deletion preview; archive unchanged",
          deletion_preview: previewDeletion(request.database, request),
        };
      case "delete":
        return {
          message: "Track and its history deleted",
          deletion: deleteEntry(request.database, request.request),
        };
      default:
        throw new AppError("USER_INPUT", "Unsupported archive operation");
    }
  }
  status(file: string): ArchiveStatus {
    return transaction(file, false, (db) => {
      const meta = db
        .prepare(
          `SELECT revision,export_revision,export_target,views_revision,storage_revision FROM archive_meta`,
        )
        .get() as Omit<ArchiveStatus, "entries" | "pending" | "export_fresh">;
      return {
        ...meta,
        schema: schemaVersion(db),
        entries: (
          db
            .prepare(`SELECT count(*) AS n FROM active_archive_entries`)
            .get() as {
            n: number;
          }
        ).n,
        pending: (
          db.prepare("SELECT count(*) AS n FROM file_operations").get() as {
            n: number;
          }
        ).n,
        export_fresh:
          meta.export_revision === meta.revision &&
          !!meta.export_target &&
          existsSync(meta.export_target) &&
          lstatSync(meta.export_target).isFile(),
      };
    });
  }
  async init(input: string, zip?: string): Promise<ArchiveResult> {
    return initializeArchive(this.xml, input, zip);
  }
  async recover(file: string): Promise<number> {
    return recoverFiles(file, this.fault);
  }
  async push(
    request: Extract<ArchiveRequest, { kind: "push" }>,
    checkCancellation: () => void = () => {},
  ): Promise<ArchiveResult> {
    return pushEntries(this.fault, request, checkCancellation);
  }
  async backup(
    file: string,
    output: string,
    selected?: string[],
    transient = false,
    options: ExportOptions = {},
    signal?: AbortSignal,
  ): Promise<ArchiveResult> {
    return exportArchive(
      {
        fault: this.fault,
        cacheDir: this.cacheDir,
        capacityMiB: this.capacityMiB,
      },
      file,
      output,
      selected,
      transient,
      options,
      signal,
    );
  }
}

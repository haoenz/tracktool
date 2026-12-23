import { lstat } from "node:fs/promises";
import {
  exportCacheSettings,
  parseBool,
  resolveApiKey,
} from "../domain/config.js";
import { AppError, checkCancelled } from "../domain/errors.js";
import { createContext } from "../services/context.js";
import { KmlService } from "../services/kml-service.js";
import type { ConfigStore } from "../services/ports.js";
import type { TaskLease, WorkRunner } from "../services/work-ports.js";
import type { BatchResult, TaskEvent } from "../shared/contracts.js";
import type {
  ImportLocations,
  WorkOutput,
  WorkRequest,
} from "../shared/work.js";
import { ArchiveClient } from "./archive/client.js";
import { databasePath } from "./archive/database.js";
import type { EditPreviews } from "./archive/edit-previews.js";
import { ImportPreviewCache } from "./import-preview-cache.js";
import { LocalKmlFiles } from "./kml-files.js";
import type { WorkFiles } from "./work-files.js";
import { WorkRequestInspector } from "./work-request.js";
import { XmlWorkers } from "./xml/client.js";
import { importTracks } from "./work/import-tracks.js";
import { fillImportedLocations } from "./work/fill-locations.js";
import { runTrackEdit } from "./work/track-edit.js";
import { exportTracks } from "./work/export-tracks.js";
import { deleteTrack } from "./work/delete-track.js";

class ScopedKmlFiles extends LocalKmlFiles {
  constructor(private readonly policy: WorkFiles) {
    super();
  }
  async write(...args: Parameters<LocalKmlFiles["write"]>) {
    await this.policy.resolve(args[0], false);
    return super.write(...args);
  }
}
export class BusinessRunner implements WorkRunner {
  private readonly importPreviews = new ImportPreviewCache();
  private readonly inspector: WorkRequestInspector;
  constructor(
    readonly files: WorkFiles,
    private readonly config: ConfigStore,
    private readonly envKey?: string,
    defaultArchive?: string,
    private readonly edits?: EditPreviews,
  ) {
    this.inspector = new WorkRequestInspector(
      files,
      config,
      envKey,
      defaultArchive,
    );
  }
  normalize(request: WorkRequest): Promise<WorkRequest> {
    return this.inspector.normalize(request);
  }
  fingerprint(request: WorkRequest, signal: AbortSignal): Promise<string> {
    return this.inspector.fingerprint(request, signal);
  }
  async run(
    request: WorkRequest,
    mode: "plan" | "apply",
    signal: AbortSignal,
    report: (event: TaskEvent) => void,
    lease?: TaskLease,
  ): Promise<{
    output: WorkOutput;
    result?: BatchResult;
    fillLocations?: ImportLocations;
  }> {
    if (
      request.operation === "track:preview" ||
      request.operation === "track:apply"
    ) {
      if (!this.edits) throw new AppError("USER_INPUT", "编辑工作流尚未初始化");
      const file = await this.trackDatabase();
      return runTrackEdit(
        request,
        file,
        this.edits,
        this.config,
        this.envKey,
        signal,
        lease,
      );
    }
    const config = await this.config.load(),
      xml = new XmlWorkers(),
      cache = exportCacheSettings(config, process.env.TRACKTOOL_MAP_CACHE_MIB),
      archive = new ArchiveClient(
        cache.enabled ? this.files.collectionCache : undefined,
        cache.capacityMiB,
      );
    const ctx = createContext({ config, mode, signal, report, xml }),
      kmlFiles = new ScopedKmlFiles(this.files),
      kml = new KmlService(kmlFiles, xml, archive);
    const o = request.options,
      input = request.inputs,
      first = input[0]!,
      database = databasePath(request.archive!),
      key = resolveApiKey(config, this.envKey),
      output: WorkOutput = { paths: [] };
    try {
      checkCancelled(signal);
      report({
        type: "log",
        level: "INFO",
        message: `${mode === "plan" ? "预览" : "执行"} ${request.operation}；输入 ${input.length} 项`,
      });

      switch (request.operation) {
        case "archive:push":
          return await importTracks(request, database, ctx, {
            files: this.files,
            kmlFiles,
            archive,
            kml,
            xml,
            importPreviews: this.importPreviews,
            key,
          });
        case "archive:delete":
          return await deleteTrack(request, database, ctx, kml, archive);
        case "archive:download":
        case "archive:backup":
        case "archive:rebuild":
          return await exportTracks(request, database, ctx, kml, this.files);
        case "archive:fill-locations":
          if (!o.locations || mode !== "apply")
            throw new AppError("USER_INPUT", "缺少入库轨迹引用");
          if (parseBool(config.auto_fill_locations) ?? true)
            output.data = await fillImportedLocations(
              this.files,
              database,
              o.locations,
              xml,
              key,
              signal,
              report,
            );
          else
            report({
              type: "log",
              level: "INFO",
              message: "自动补全已关闭，已跳过起终点行政区补全",
            });

          break;
        case "archive:init":
        case "archive:import-zip":
          if (mode === "plan") {
            try {
              await lstat(database);
              throw new AppError("USER_INPUT", "目标目录已经存在归档数据库");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
          }
          output.data = await kml.archiveOperation(ctx, {
            kind: "init",
            directory: database,
            ...(request.operation === "archive:import-zip"
              ? { zip: first }
              : {}),
          });

          break;
        case "archive:status":
        case "archive:recover":
          output.data = await kml.archiveOperation(ctx, {
            kind: request.operation === "archive:status" ? "status" : "recover",
            database,
          });
          break;
      }
      return { output };
    } finally {
      await archive.close();
      await xml.close();
    }
  }
  trackDatabase(): Promise<string> {
    return this.inspector.trackDatabase();
  }
}

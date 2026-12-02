import type { ArchiveInput, Category } from "../domain/archive.js";
import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { entryName } from "../domain/archive.js";
import { parseBool, resolveApiKey, tagMap } from "../domain/config.js";
import { AppError, checkCancelled, errorInfo } from "../domain/errors.js";
import { createContext } from "../services/context.js";
import { KmlService } from "../services/kml-service.js";
import type { ConfigStore } from "../services/ports.js";
import type { TaskLease, WorkRunner } from "../services/work-ports.js";
import { collectionTargets } from "../shared/collection-export.js";
import type { BatchResult, TaskEvent } from "../shared/contracts.js";
import type {
  ImportItem,
  ImportLocations,
  WorkOutput,
  WorkRequest,
} from "../shared/work.js";
import { ArchiveClient } from "./archive/client.js";
import { deletionReceipt } from "./archive/deletion.js";
import { databasePath, readTransaction } from "./archive/database.js";
import { EditError, editReceipt } from "./archive/edit-receipt.js";
import { EditPreviews } from "./archive/edit-previews.js";
import { archiveId } from "./archive/versions.js";
import { fillEndpointLocations } from "./archive/endpoint-locations.js";
import { readZip } from "./archive/zip.js";
import { GoogleElevation } from "./elevation.js";
import { GoogleGeocode } from "./geocode.js";
import { ImportPreviewCache } from "./import-preview-cache.js";
import { LocalKmlFiles } from "./kml-files.js";
import { WorkFiles } from "./work-files.js";
import { WorkRequestInspector } from "./work-request.js";
import { XmlWorkers } from "./xml/client.js";
function importEntries(database: string, candidates: ArchiveInput[]) {
  return readTransaction(database, (db) => {
    // Start with the batch so SQLite probes the unique path index even in a large active archive.
    const rows = db
      .prepare(
        `SELECT e.path,e.sha256 FROM json_each(?) AS candidates
         CROSS JOIN active_archive_entries AS e WHERE e.path=candidates.value`,
      )
      .all(JSON.stringify([...new Set(candidates.map((e) => e.member))])) as {
      path: string;
      sha256: string;
    }[];
    return new Map(rows.map((row) => [row.path, row.sha256]));
  });
}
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
  private async fillImportedLocations(
    database: string,
    locations: ImportLocations,
    xml: XmlWorkers,
    key: string,
    signal: AbortSignal,
    report: (event: TaskEvent) => void,
  ) {
    const file = await this.files.resolve(database);
    if (readTransaction(file, archiveId) !== locations.archiveId)
      throw new AppError("USER_INPUT", "入库轨迹库已切换，无法补全行政区");
    const entries = locations.entryIds;
    report({
      type: "log",
      level: "INFO",
      message: `正在补全 ${entries.length} 条轨迹的起终点行政区`,
    });
    if (!key) {
      report({
        type: "log",
        level: "WARNING",
        message: "未配置 Google API key，已跳过起终点行政区补全",
      });
      return;
    }
    const summary = await fillEndpointLocations(
      file,
      xml,
      new GoogleGeocode(),
      key,
      signal,
      {
        entries,
        onProgress: (value) => {
          if (typeof value.error === "string")
            report({
              type: "log",
              level: "WARNING",
              message: `起终点行政区补全失败：${value.error}`,
            });
        },
      },
    );
    report({
      type: "log",
      level: "INFO",
      message: `起终点行政区补全完成：保存 ${summary.saved} 个端点，复用 ${summary.reused} 个，失败 ${summary.failed} 条轨迹`,
    });
    if (summary.failed)
      throw new AppError(
        "PARTIAL",
        `有 ${summary.failed} 条轨迹的行政区未能补全，可重试补全任务`,
      );
    return summary;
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
    if (request.operation.startsWith("track:")) {
      if (!this.edits) throw new AppError("USER_INPUT", "编辑工作流尚未初始化");
      const file = await this.trackDatabase();
      if (request.operation === "track:preview") {
        const p = request.options.trackPreview!;
        return {
          output: {
            paths: [],
            data: await this.edits.create(
              file,
              p.id,
              p.request,
              signal,
              async (raw, operation) => {
                const config = await this.config.load();
                const xml = new XmlWorkers();
                try {
                  if (operation.kind === "set_tag") {
                    if (!tagMap(config).has(operation.tag))
                      throw new AppError(
                        "USER_INPUT",
                        "未知活动标签，请刷新后重新选择",
                      );
                    const result = await xml.run(
                      raw,
                      {
                        kind: "edit",
                        operation: {
                          kind: "set-tag",
                          tag: operation.tag,
                          create: true,
                        },
                      },
                      signal,
                    );
                    return Buffer.from(result.edit!.outputs[0]!.xml);
                  }
                  const locations = (
                    await xml.run(
                      raw,
                      { kind: "edit", operation: { kind: "altitude-targets" } },
                      signal,
                    )
                  ).edit!.locations!;
                  if (!locations.length) return raw;
                  const values = await new GoogleElevation().get(
                    locations,
                    resolveApiKey(config, this.envKey),
                    signal,
                  );
                  const result = await xml.run(
                    raw,
                    {
                      kind: "edit",
                      operation: { kind: "altitude-apply", values },
                    },
                    signal,
                  );
                  return Buffer.from(result.edit!.outputs[0]!.xml);
                } finally {
                  await xml.close();
                }
              },
            ),
          },
        };
      }
      if (!lease) throw new AppError("TOOL", "编辑提交缺少任务租约");
      if (file !== request.archive)
        throw new EditError("SOURCE_CHANGED", "轨迹库已切换");
      const client = new ArchiveClient(),
        input = request.options.trackApply!;
      const data = await client
        .applyEdit(file, { stateFile: this.edits.file, input, lease }, signal)
        .finally(() => client.close())
        .catch((error: unknown) => {
          if (error instanceof AppError && error.code === "USER_INPUT")
            throw error;
          // Cancellation may terminate a worker after COMMIT but before its reply.
          const prior = readTransaction(file, (db) => editReceipt(db, input));
          if (!prior) throw error;
          return prior;
        });
      return { output: { paths: [], committed: true, data } };
    }
    const config = await this.config.load(),
      xml = new XmlWorkers(),
      archive = new ArchiveClient();
    const ctx = createContext({ config, mode, signal, report, xml }),
      kmlFiles = new ScopedKmlFiles(this.files),
      kml = new KmlService(kmlFiles, xml, archive);
    const o = request.options,
      input = request.inputs,
      first = input[0]!,
      database = databasePath(request.archive!),
      key = resolveApiKey(config, this.envKey),
      output: WorkOutput = { paths: [] };
    let result: BatchResult | undefined;
    let fillLocations: ImportLocations | undefined;
    const paths = new Set<string>();
    const kmlInputs = async () => {
      const values: string[] = [];
      for (const name of input) {
        if ((await lstat(name)).isDirectory())
          values.push(
            ...(await readdir(name, { withFileTypes: true }))
              .filter(
                (e) => e.isFile() && e.name.toLowerCase().endsWith(".kml"),
              )
              .map((e) => path.join(name, e.name)),
          );
        else values.push(name);
      }
      return values.sort();
    };
    try {
      checkCancelled(signal);
      report({
        type: "log",
        level: "INFO",
        message: `${mode === "plan" ? "预览" : "执行"} ${request.operation}；输入 ${input.length} 项`,
      });
      if (request.operation.startsWith("archive:")) {
        const kind = request.operation.slice(8);
        if (kind === "fill-locations") {
          if (!o.locations || mode !== "apply")
            throw new AppError("USER_INPUT", "缺少入库轨迹引用");
          if (parseBool(config.auto_fill_locations) ?? true)
            output.data = await this.fillImportedLocations(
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
        } else if (kind === "push") {
          const files = [...new Set(await kmlInputs())];
          const validated = new Map<string, ArchiveInput>();
          const tagChanges: { path: string; tag: string; sha256: string }[] =
            [];
          const items: ImportItem[] = [];
          const failures = new Map<string, ReturnType<typeof errorInfo>>();
          const adjustments = new Map(
            (o.importFiles ?? []).map((item) => [item.path, item]),
          );
          const tags = tagMap(config);
          for (const file of files) {
            checkCancelled(signal);
            let sourceTag: string | undefined;
            try {
              const adjustment = adjustments.get(file);
              const tag = adjustment?.tag;
              const staged = await this.files.stagedDigest(file);
              const source = staged
                ? {
                    path: file,
                    name: path.basename(file),
                    sha256: staged,
                    load: async () => {
                      const content = await kmlFiles.read(file);
                      if (content.sha256 !== staged)
                        throw new AppError(
                          "USER_INPUT",
                          "入库源文件已更改，请重新预览",
                        );
                      return content.bytes;
                    },
                  }
                : await kmlFiles.read(file);
              const summary = await this.importPreviews.inspect(
                source,
                xml,
                tag,
                signal,
              );
              sourceTag = summary.tag || undefined;
              if (tag !== undefined && !tags.has(tag))
                throw new AppError("USER_INPUT", `未知活动标签：${tag}`);
              const chosen = ((tag !== undefined ? tags.get(tag) : undefined) ??
                o.category ??
                tags.get(summary.tag)) as Category | undefined;
              if (!chosen)
                throw new AppError(
                  "USER_INPUT",
                  "无法识别活动标签，请选择活动标签",
                );
              const name = adjustment?.name ?? source.name;
              const member = entryName(name, chosen);
              validated.set(file, {
                source: source.path,
                member,
                category: chosen,
                sha256: summary.sha256,
              });
              if (tag !== undefined && tag !== summary.tag)
                tagChanges.push({ path: file, tag, sha256: source.sha256 });
              items.push({
                path: file,
                member,
                category: chosen,
                tag: tag ?? sourceTag,
                sourceTag,
                status: "new",
                reason: "新增轨迹",
              });
            } catch (e) {
              if (e instanceof AppError && e.code === "CANCELLED") throw e;
              failures.set(file, errorInfo(e));
              items.push({
                path: file,
                tag: sourceTag,
                sourceTag,
                status: "invalid",
                reason: e instanceof Error ? e.message : String(e),
              });
            }
            report({
              type: "progress",
              completed: items.length,
              total: files.length,
            });
          }
          const candidates = [...validated.values()];
          const existing = importEntries(database, candidates);
          for (const item of items) {
            if (item.status === "invalid") continue;
            const { member, sha256 } = validated.get(item.path)!;
            const prior = existing.get(member);
            if (!prior) existing.set(member, sha256);
            else if (prior === sha256) {
              item.status = "duplicate";
              item.reason = "与已有轨迹或本批次文件重复，将跳过";
            } else {
              item.status = "conflict";
              item.reason = "已有同名轨迹，但内容不同；请修改名称或移除此文件";
            }
          }
          output.data = { import_items: items };
          if (
            mode === "apply" &&
            items.some((i) => i.status === "invalid" || i.status === "conflict")
          )
            throw new AppError(
              "USER_INPUT",
              "入库校验失败，本批次未写入任何轨迹；请修正后重新上传",
            );
          // Preview already validated every file; do not parse the batch a second time.
          // Conflicts retain their existing successful-plan status and are blocked by apply.
          if (!items.some((item) => item.status === "conflict")) {
            result = {
              items: items.map((item) =>
                item.status === "invalid"
                  ? {
                      status: "failed",
                      path: item.path,
                      error: failures.get(item.path)!,
                    }
                  : { status: "succeeded", path: item.path },
              ),
              exitCode: items.some((item) => item.status === "invalid") ? 3 : 0,
            };
          }
          if (mode === "apply") {
            for (const change of tagChanges)
              await kml.setImportTag(
                ctx,
                change.path,
                change.tag,
                change.sha256,
              );
            const autoFill = parseBool(config.auto_fill_locations) ?? true;
            if (autoFill && !key && items.some((item) => item.status === "new"))
              report({
                type: "log",
                level: "WARNING",
                message: "未配置 Google API key，已跳过起终点行政区补全",
              });
            if (candidates.length) {
              // Consume the transaction result directly. A cancelled log callback after COMMIT
              // must never turn a successful import into a cancelled task.
              const saved = await archive.execute(
                {
                  kind: "push",
                  database,
                  entries: candidates,
                },
                signal,
              );
              const imported = saved.imported!;
              for (const [index, entry] of imported.entries.entries()) {
                const item = items[index]!;
                item.entryId = entry.id;
                item.status = entry.created ? "new" : "duplicate";
                item.reason = entry.created
                  ? "新增轨迹"
                  : "与已有轨迹或本批次文件重复，将跳过";
              }
              const entryIds = imported.entries
                .filter((entry) => entry.created)
                .map((entry) => entry.id);
              if (autoFill && key && entryIds.length)
                fillLocations = { archiveId: imported.archiveId, entryIds };
            }
            output.committed = true;
          }
        } else if (kind === "init" || kind === "import-zip") {
          if (mode === "plan") {
            try {
              await lstat(database);
              throw new AppError("USER_INPUT", "目标目录已经存在归档数据库");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
            if (kind === "import-zip") await readZip(first, () => {});
          }
          output.data = await kml.archiveOperation(ctx, {
            kind: "init",
            directory: database,
            ...(kind === "import-zip" ? { zip: first } : {}),
          });
        } else if (kind === "download") {
          const value = await kml.archiveOperation(ctx, {
            kind: "download",
            database,
            name: o.name,
            entry_id: o.entryId,
            category: o.category,
            version_id: o.versionId,
            output: request.output!,
          });
          output.data = value;
          value.paths?.forEach((p) => paths.add(p));
        } else if (kind === "delete") {
          if (!o.deletion)
            throw new AppError("USER_INPUT", "删除需要固定的预览引用");
          const deletion = o.deletion;
          if (mode === "plan") {
            output.data = await kml.archiveOperation(ctx, {
              kind: "delete-preview",
              database,
              entry_id: deletion.expected.entry_id,
            });
          } else {
            try {
              output.data = await kml.archiveOperation(ctx, {
                kind: "delete",
                database,
                request: deletion,
              });
            } catch (error) {
              // A terminated worker may already have committed. Wait for it before reading the receipt.
              await archive.close();
              const receipt = readTransaction(database, (db) =>
                deletionReceipt(db, deletion),
              );
              if (!receipt) throw error;
              output.data = {
                message: "Track and its history deleted",
                deletion: receipt,
              };
            }
            output.committed = true;
          }
        } else if (kind === "backup") {
          const target = request.output!;
          if (!this.files.exportDirectory(target))
            throw new AppError("USER_INPUT", "临时导出目录无效，请重新导出");
          output.temporary = true;
          output.data = await kml.archiveOperation(ctx, {
            kind: "backup",
            exportOptions: { format: o.format, compression: o.compression },
            temporary: true,
            entries: o.entries,
            database,
            output: target,
          });
          paths.add(target);
        } else if (kind === "rebuild") {
          const target = request.output!;
          if (!this.files.exportDirectory(target))
            throw new AppError("USER_INPUT", "临时导出目录无效，请重新导出");
          output.temporary = true;
          output.data = await kml.archiveOperation(ctx, {
            kind: "rebuild",
            collection: o.collection,
            entries: o.entries,
            database,
            output: target,
          });
          for (const { name } of collectionTargets(o.collection))
            paths.add(path.join(target, name));
        } else
          output.data = await kml.archiveOperation(ctx, {
            kind: kind as "status" | "recover",
            database,
          });
      }
      output.paths =
        mode === "apply"
          ? (
              await Promise.all(
                [...paths].map(async (p) => {
                  try {
                    const resolved = await this.files.resolve(p);
                    return (await lstat(resolved)).isFile()
                      ? resolved
                      : undefined;
                  } catch {
                    return undefined;
                  }
                }),
              )
            ).filter((p): p is string => !!p)
          : [...paths];
      return {
        output,
        fillLocations,
        result: result
          ? { items: result.items, exitCode: result.exitCode }
          : undefined,
      };
    } finally {
      await archive.close();
      await xml.close();
    }
  }
  trackDatabase(): Promise<string> {
    return this.inspector.trackDatabase();
  }
}

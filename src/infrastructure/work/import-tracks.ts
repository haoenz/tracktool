import { lstat, readdir } from "node:fs/promises";
import path from "node:path";
import { parseBool } from "../../domain/config.js";
import { AppError } from "../../domain/errors.js";
import type { KmlService } from "../../services/kml-service.js";
import type {
  ImportLocations,
  WorkOutput,
  WorkRequest,
} from "../../shared/work.js";
import type { ArchiveClient } from "../archive/client.js";
import type { ImportPreviewCache } from "../import-preview-cache.js";
import type { LocalKmlFiles } from "../kml-files.js";
import type { WorkFiles } from "../work-files.js";
import type { XmlWorkers } from "../xml/client.js";
import type { Context } from "../../services/context.js";
import { planImportBatch } from "../../services/import-batch.js";

async function kmlInputs(input: string[]) {
  const values: string[] = [];
  for (const name of input) {
    if ((await lstat(name)).isDirectory())
      values.push(
        ...(await readdir(name, { withFileTypes: true }))
          .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(".kml"))
          .map((e) => path.join(name, e.name)),
      );
    else values.push(name);
  }
  return values.sort();
}

export async function importTracks(
  request: WorkRequest,
  database: string,
  ctx: Context,
  dependencies: {
    files: WorkFiles;
    kmlFiles: LocalKmlFiles;
    archive: ArchiveClient;
    kml: KmlService;
    xml: XmlWorkers;
    importPreviews: ImportPreviewCache;
    key: string;
  },
) {
  const { mode, signal, report, config } = ctx;
  const {
    files: policy,
    archive,
    xml,
    kml,
    kmlFiles,
    importPreviews,
    key,
  } = dependencies;
  const output: WorkOutput = { paths: [] };
  let fillLocations: ImportLocations | undefined;
  const files = [...new Set(await kmlInputs(request.inputs))];
  const { candidates, tagChanges, items, result } = await planImportBatch(
    ctx,
    files,
    request.options,
    {
      async inspect(file, tag) {
        const staged = await policy.stagedDigest(file);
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
        const summary = await importPreviews.inspect(source, xml, tag, signal);

        return { ...summary, name: source.name, sourceSha: source.sha256 };
      },
      plan: (entries, changes) =>
        archive.planPush(database, entries, changes, signal),
    },
  );
  output.data = { import_items: items };
  if (mode === "apply") {
    for (const change of tagChanges)
      await kml.setImportTag(ctx, change.path, change.tag, change.sha256);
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
        item.entryId = entry.created || !entry.inactive ? entry.id : undefined;
        item.status = entry.created ? "new" : "duplicate";
        item.reason = entry.created ? "新增轨迹" : entry.reason;
        item.duplicate = entry.created ? undefined : entry.duplicate;
      }
      const entryIds = imported.entries
        .filter((entry) => entry.created)
        .map((entry) => entry.id);
      if (autoFill && key && entryIds.length)
        fillLocations = { archiveId: imported.archiveId, entryIds };
    }
    output.committed = true;
  }
  return { output, fillLocations, result };
}

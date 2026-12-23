import { lstat } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import type { KmlService } from "../../services/kml-service.js";
import type { WorkOutput, WorkRequest } from "../../shared/work.js";
import { plannedCollectionTargets } from "../archive/collections.js";
import type { WorkFiles } from "../work-files.js";
import type { Context } from "../../services/context.js";

export async function exportTracks(
  request: WorkRequest,
  database: string,
  ctx: Context,
  kml: KmlService,
  files: WorkFiles,
) {
  const { mode } = ctx;
  const o = request.options;
  const paths = new Set<string>();
  const output: WorkOutput = { paths: [] };
  if (request.operation === "archive:download") {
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
  } else {
    const target = request.output!;
    if (!files.exportDirectory(target))
      throw new AppError("USER_INPUT", "临时导出目录无效，请重新导出");
    output.temporary = true;
    if (request.operation === "archive:backup") {
      output.data = await kml.archiveOperation(ctx, {
        kind: "backup",
        exportOptions: { format: o.format, compression: o.compression },
        temporary: true,
        entries: o.entries,
        database,
        output: target,
      });
      paths.add(target);
    } else {
      const rebuilt = await kml.archiveOperation(ctx, {
        kind: "rebuild",
        collection: o.collection,
        entries: o.entries,
        database,
        output: target,
      });
      output.data = rebuilt;
      if (mode === "plan") {
        for (const { name } of plannedCollectionTargets(
          database,
          o.collection,
          o.entries,
        ))
          paths.add(path.join(target, name));
      } else {
        for (const file of rebuilt.paths ?? []) paths.add(file);
      }
    }
  }
  output.paths =
    mode === "apply"
      ? (
          await Promise.all(
            [...paths].map(async (p) => {
              try {
                const resolved = await files.resolve(p);
                return (await lstat(resolved)).isFile() ? resolved : undefined;
              } catch {
                return undefined;
              }
            }),
          )
        ).filter((p): p is string => !!p)
      : [...paths];
  return { output };
}

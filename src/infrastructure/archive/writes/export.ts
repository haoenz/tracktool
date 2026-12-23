import {
  linkSync,
  lstatSync,
  mkdirSync,
  renameSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import type { ArchiveResult } from "../../../domain/archive.js";
import { AppError, checkCancelled } from "../../../domain/errors.js";
import { validateExport } from "../../../domain/export-format.js";
import type { ExportOptions } from "../../../shared/export-format.js";
import {
  digest,
  present,
  syncDirectory,
  temporary,
} from "../../durable-files.js";
import { connect, rawObject, snapshot } from "../database.js";
import { ExportMembers } from "../export-members.js";
import { CollectionCache } from "../collection-cache.js";
import {
  checkPackedStructure,
  readPackedExport,
  writePackedExport,
} from "../packed-export.js";
import type { FaultHook } from "./faults.js";

export async function exportArchive(
  {
    fault,
    cacheDir,
    capacityMiB,
  }: { fault: FaultHook; cacheDir?: string; capacityMiB?: number },
  file: string,
  output: string,
  selected?: string[],
  transient = false,
  options: ExportOptions = {},
  signal?: AbortSignal,
): Promise<ArchiveResult> {
  validateExport(output, options);
  checkCancelled(signal);
  if (output === file) throw new AppError("USER_INPUT", "不能覆盖轨迹库文件");
  mkdirSync(path.dirname(output), { recursive: true });
  const stage = temporary(output);
  const previous = temporary(output);
  let published = false;
  let retained = false;
  const warnings: string[] = [];
  try {
    const revision = await snapshot(file, async (db) => {
      const rev = (
        db.prepare("SELECT revision FROM archive_meta").get() as {
          revision: number;
        }
      ).revision;
      const cache = CollectionCache.open(cacheDir, file, capacityMiB);
      try {
        const members = new ExportMembers(
          db,
          cache,
          selected,
          () => checkCancelled(signal),
          options,
        );
        const entries = members.rows;
        // Re-reading every member after writing doubles CPU on large exports.
        // Byte verification stays available behind an explicit switch; the
        // default path validates the container plus the writer's own checks.
        const verify = process.env.TRACKTOOL_VERIFY_EXPORT === "1";
        const expectedHashes: string[] = [];
        function* originals() {
          for (const e of entries) {
            checkCancelled(signal);
            const fallback = e.manifest_status !== "ready";
            if (fallback)
              warnings.push(
                `${e.path}: 段清单不可用，压缩包中保留原字节，未应用展示设置`,
              );
            const member = fallback ? undefined : members.complete(e, true);
            if (member?.compressed) {
              if (verify) expectedHashes.push(member.compressed.checksum);
              yield { path: e.path, compressed: member.compressed };
            } else {
              const raw = member ? member.content! : rawObject(db, e.sha256);
              if (verify) expectedHashes.push(digest(raw));
              yield { path: e.path, raw };
            }
          }
        }
        await writePackedExport(stage, originals(), options, signal);
        if (!verify) {
          await checkPackedStructure(
            stage,
            entries.map((entry) => entry.path),
            options,
            signal,
          );
        } else {
          let index = 0;
          await readPackedExport(
            stage,
            (name, raw) => {
              const expected = entries[index++];
              if (
                !expected ||
                expected.path !== name ||
                expectedHashes[index - 1] !== digest(raw)
              )
                throw new AppError("USER_INPUT", "压缩包内容校验失败");
            },
            options,
            signal,
          );
          if (index !== entries.length)
            throw new AppError("USER_INPUT", "压缩包内容校验失败");
        }
        return rev;
      } finally {
        cache?.close();
      }
    });
    checkCancelled(signal);
    await fault("before-export-publish");
    checkCancelled(signal);
    const db = connect(file, true);
    try {
      const newer = db
        .prepare(
          `SELECT revision FROM export_receipts WHERE target=? AND kind='kml_bundle'`,
        )
        .get(output) as { revision: number } | undefined;
      if (newer && newer.revision > revision)
        throw new AppError(
          "USER_INPUT",
          "A newer snapshot was already exported to this target",
        );
      if (present(output)) {
        if (lstatSync(output).isSymbolicLink())
          throw new AppError(
            "USER_INPUT",
            "Refusing symbolic link backup target",
          );
        linkSync(output, previous);
      }
      renameSync(stage, output);
      published = true;
      syncDirectory(path.dirname(output));
      await fault("export-published");
      if (!selected && !transient) {
        db.prepare(
          "UPDATE archive_meta SET export_revision=?,export_target=? WHERE singleton=1",
        ).run(revision, output);
        db.prepare(
          "INSERT INTO export_receipts VALUES (?,'kml_bundle',?,NULL) ON CONFLICT(target,kind) DO UPDATE SET revision=excluded.revision",
        ).run(output, revision);
      }
      await fault("before-export-commit");
      db.exec("COMMIT");
    } catch (error) {
      if (published) {
        try {
          if (present(previous)) renameSync(previous, output);
          else unlinkSync(output);
          syncDirectory(path.dirname(output));
        } catch {
          retained = true;
          throw new AppError(
            "TOOL",
            `Export rollback needs recovery; previous copy: ${previous}`,
            { cause: error },
          );
        }
      }
      throw error;
    } finally {
      if (db.inTransaction) db.exec("ROLLBACK");
      db.close();
    }
    return {
      message: "展示 KML 压缩包导出完成",
      paths: [output],
      warnings,
    };
  } finally {
    rmSync(stage, { force: true });
    if (!retained) rmSync(previous, { force: true });
  }
}

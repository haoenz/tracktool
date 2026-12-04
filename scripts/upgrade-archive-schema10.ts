import Database from "better-sqlite3";
import { closeSync, linkSync, mkdirSync, openSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { AppError } from "../dist/node/domain/errors.js";
import {
  removeStaging,
  verifyArchive,
} from "../dist/node/infrastructure/archive/full-backup.js";
import {
  OPERATION_DELETE_GUARD,
  SCHEMA_VERSION,
} from "../dist/node/infrastructure/archive/schema.js";
import {
  present,
  syncDirectory,
  syncFile,
  temporary,
} from "../dist/node/infrastructure/durable-files.js";

export async function upgradeSchema10(sourceFile: string, output: string) {
  if (SCHEMA_VERSION !== 11)
    throw new AppError("USER_INPUT", "此一次性工具只用于升级到 schema 11");
  if (!output.endsWith(".sqlite3") || present(output))
    throw new AppError(
      "USER_INPUT",
      "升级目标必须是不存在的 .sqlite3 文件，不能覆盖旧库",
    );
  const source = new Database(sourceFile, {
    readonly: true,
    fileMustExist: true,
  });
  const stage = temporary(output);
  let db: Database.Database | undefined;
  try {
    mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
    closeSync(openSync(stage, "wx", 0o600));
    await source.backup(stage);
    db = new Database(stage, { fileMustExist: true });
    if (db.pragma("user_version", { simple: true }) !== 10)
      throw new AppError("USER_INPUT", "源文件必须是 schema 10 轨迹库");
    const stamp = db
      .transaction(() => {
        db!.exec(`DROP TRIGGER operation_no_delete; ${OPERATION_DELETE_GUARD}
        PRAGMA user_version=${SCHEMA_VERSION};
        UPDATE archive_meta SET storage_revision=storage_revision+1;`);
        return verifyArchive(db!);
      })
      .immediate();
    db.pragma("journal_mode=DELETE");
    db.close();
    db = undefined;
    syncFile(stage);
    linkSync(stage, output);
    syncDirectory(path.dirname(output));
    return { source: sourceFile, output, ...stamp };
  } finally {
    db?.close();
    source.close();
    removeStaging(stage);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href
) {
  const [source, output, ...extra] = process.argv.slice(2);
  if (!source || !output || extra.length) {
    process.stderr.write(
      "用法：node scripts/upgrade-archive-schema10.ts 源库.sqlite3 新库.sqlite3\n",
    );
    process.exitCode = 1;
  } else {
    try {
      console.log(
        JSON.stringify(
          await upgradeSchema10(path.resolve(source), path.resolve(output)),
          null,
          2,
        ),
      );
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    }
  }
}

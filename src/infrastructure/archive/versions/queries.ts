import type Database from "better-sqlite3";
import { AppError } from "../../../domain/errors.js";
import type {
  EntrySnapshot,
  VersionRef,
} from "../../../domain/track-version.js";

import type { PublishResult } from "./model.js";

export function archiveId(db: Database.Database): string {
  return (
    db
      .prepare("SELECT archive_id FROM archive_meta WHERE singleton=1")
      .get() as { archive_id: string }
  ).archive_id;
}
export function currentEntry(db: Database.Database, id: string): EntrySnapshot {
  const row = db
    .prepare(
      `SELECT e.id AS entry_id,e.path,e.category,e.filename_date,e.state,e.generation,
    e.current_version_id AS version_id,e.current_presentation_id AS presentation_id,v.sha256
    FROM archive_entries e JOIN track_versions v ON e.current_version_id=v.id WHERE e.id=?`,
    )
    .get(id) as EntrySnapshot | undefined;
  if (!row) throw new AppError("USER_INPUT", `找不到轨迹：${id}`);
  return row;
}
export function checkRef(
  db: Database.Database,
  ref: VersionRef,
  allowPending = false,
): EntrySnapshot {
  const current = currentEntry(db, ref.entry_id);
  if (
    current.generation !== ref.generation ||
    current.version_id !== ref.version_id ||
    current.presentation_id !== ref.presentation_id ||
    current.sha256 !== ref.sha256
  )
    throw new AppError("USER_INPUT", "预览后轨迹已变化，请刷新后重试");
  if (
    !allowPending &&
    db
      .prepare("SELECT 1 FROM file_operations WHERE entry_id=?")
      .get(ref.entry_id)
  )
    throw new AppError(
      "USER_INPUT",
      "行程存在未完成的文件操作；请先执行 archive recover",
    );
  return current;
}
export function checkDeletedOperation(
  db: Database.Database,
  operationId: string,
): void {
  if (
    db
      .prepare(
        "SELECT 1 FROM track_operation_deletions WHERE operation_id=? LIMIT 1",
      )
      .get(operationId)
  )
    throw new AppError(
      "USER_INPUT",
      "操作包含已删除的行程，无法重放或整组恢复",
    );
}
export function replay(
  db: Database.Database,
  key: string,
  hash: string,
): PublishResult | undefined {
  const prior = db
    .prepare(
      "SELECT id,request_sha256,result_json FROM track_operations WHERE request_key=?",
    )
    .get(key) as
    { id: string; request_sha256: string; result_json: string } | undefined;
  if (!prior) return;
  checkDeletedOperation(db, prior.id);
  if (prior.request_sha256 !== hash)
    throw new AppError("USER_INPUT", "幂等标识已用于不同的请求");
  return JSON.parse(prior.result_json) as PublishResult;
}
export function requireArchive(db: Database.Database, id: string): void {
  if (archiveId(db) !== id) throw new AppError("USER_INPUT", "轨迹库已切换");
  if (!db.inTransaction) throw new Error("版本写入需要事务");
}

export function operationEffects(db: Database.Database, operationId: string) {
  return db
    .prepare(
      "SELECT entry_id,before_json,after_json FROM track_operation_effects WHERE operation_id=? ORDER BY entry_id",
    )
    .all(operationId) as {
    entry_id: string;
    before_json: string | null;
    after_json: string;
  }[];
}

export function versionDigest(
  db: Database.Database,
  entryId: string,
  versionId: string,
  missing = "版本不存在",
): string {
  const row = db
    .prepare("SELECT sha256 FROM track_versions WHERE entry_id=? AND id=?")
    .get(entryId, versionId) as { sha256: string } | undefined;
  if (!row) throw new AppError("USER_INPUT", missing);
  return row.sha256;
}

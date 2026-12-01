import Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import type { EditApply } from "../../shared/track-edit.js";
import { SCHEMA_VERSION } from "./schema.js";
import { readTransaction, schemaVersion } from "./database.js";
import { archiveId, type PublishResult } from "./versions.js";

export class EditError extends AppError {
  constructor(
    readonly reason: string,
    message: string,
    readonly status = reason === "PREVIEW_EXPIRED" ? 410 : 409,
  ) {
    super("USER_INPUT", message);
  }
}

/** A committed archive receipt remains authoritative after task or preview cleanup. */
export function editReceipt(
  db: Database.Database,
  request: EditApply,
): PublishResult | undefined {
  if (archiveId(db) !== request.archive_id)
    throw new EditError("SOURCE_CHANGED", "轨迹库已切换");
  const row = db
    .prepare(
      "SELECT id,params_json,result_json FROM track_operations WHERE request_key=?",
    )
    .get(request.request_key) as
    { id: string; params_json: string; result_json: string } | undefined;
  if (!row) return;
  const params = JSON.parse(row.params_json) as {
    preview_id?: string;
    preview_sha256?: string;
  };
  if (
    params.preview_id !== request.preview_id ||
    params.preview_sha256 !== request.preview_sha256
  )
    throw new EditError("IDEMPOTENCY_CONFLICT", "请求键已用于不同的操作");
  if (
    db
      .prepare("SELECT 1 FROM track_operation_deletions WHERE operation_id=?")
      .get(row.id)
  )
    throw new EditError(
      "RESTORE_DEPENDENCY_CHANGED",
      "操作包含已删除条目，不能回放",
    );
  return JSON.parse(row.result_json) as PublishResult;
}

/** Hold the archive writer reservation through task settlement: a late worker must either have
 * committed already, or see the recovered task when it checks ownership inside its transaction. */
export function recoverEditReceipt(
  file: string,
  request: EditApply,
  settle: (result: PublishResult | undefined) => void,
) {
  const committed = readTransaction(file, (db) => editReceipt(db, request), 0);
  if (committed) {
    settle(committed);
    return;
  }
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.pragma("query_only=ON");
    if (schemaVersion(db) !== SCHEMA_VERSION)
      throw new AppError("USER_INPUT", "轨迹库格式不受支持");
    settle(editReceipt(db, request));
  } finally {
    db.close();
  }
}

import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  RollbackApplySchema,
  type RollbackApply,
  type RollbackPreview,
} from "../../shared/archive-actions.js";
import type { EntrySnapshot } from "../../shared/track-edit.js";
import { readTransaction, transaction } from "./database.js";
import {
  deleteScopedRows,
  deleteUnusedObjects,
  withDeletionScope,
} from "./deletion.js";
import { EditError } from "./edit-receipt.js";
import { hashJson } from "./identity.js";
import { historyOperation } from "./track-reader.js";
import { archiveId, currentEntry } from "./versions.js";

type HistoryRow = {
  id: string;
  kind: string;
  params_json: string;
  created_at: string;
  after_json: string;
};

function planRollback(
  db: Database.Database,
  entryId: string,
  operationId: string,
) {
  const current = currentEntry(db, entryId);
  if (current.state !== "active")
    throw new AppError("USER_INPUT", "只能回退当前活动行程");
  const history = db
    .prepare(
      `SELECT o.id,o.kind,o.params_json,o.created_at,e.after_json
     FROM track_operation_effects e JOIN track_operations o ON o.id=e.operation_id
     WHERE e.entry_id=? ORDER BY json_extract(e.after_json,'$.generation') DESC,o.rowid DESC`,
    )
    .all(entryId) as HistoryRow[];
  const cut = history.findIndex((row) => row.id === operationId);
  const selected = history[cut];
  if (!selected)
    throw new EditError(
      "SOURCE_CHANGED",
      "所选历史记录已不存在，请刷新历史记录",
    );
  if (cut === 0)
    throw new EditError(
      "SOURCE_CHANGED",
      "所选记录已是当前状态，请刷新历史记录",
    );
  const target = JSON.parse(selected.after_json) as EntrySnapshot;
  if (target.state !== "active")
    throw new AppError("USER_INPUT", "所选历史记录不是活动行程状态");
  const version = db
    .prepare(
      `SELECT v.version_no FROM track_versions v JOIN track_presentations p ON p.version_id=v.id
     WHERE v.id=? AND v.entry_id=? AND p.id=?`,
    )
    .get(target.version_id, entryId, target.presentation_id) as
    { version_no: number } | undefined;
  if (!version)
    throw new EditError("SOURCE_CHANGED", "所选轨迹版本或展示快照已不存在");

  const tail = history.slice(0, cut);
  const operationIds = new Set(tail.map((row) => row.id));
  const operationsJson = JSON.stringify([...operationIds]);
  const versions = db
    .prepare(
      "SELECT id,operation_id FROM track_versions WHERE entry_id=? AND version_no>? ORDER BY version_no",
    )
    .all(entryId, version.version_no) as { id: string; operation_id: string }[];
  const versionsJson = JSON.stringify(versions.map((row) => row.id));
  const presentations = db
    .prepare(
      `SELECT p.id FROM track_presentations p JOIN track_versions v ON v.id=p.version_id
     WHERE v.entry_id=? AND p.operation_id IN (SELECT value FROM json_each(?)) ORDER BY p.id`,
    )
    .all(entryId, operationsJson) as { id: string }[];
  const presentationsJson = JSON.stringify(presentations.map((row) => row.id));
  const blockers = new Set<string>();
  if (tail.some((row) => row.kind === "split_journey"))
    blockers.add("回退范围包含拆分行程操作。");
  if (
    versions.some((row) => !operationIds.has(row.operation_id)) ||
    presentations.some((row) => row.id === target.presentation_id) ||
    db
      .prepare(
        `SELECT 1 FROM track_versions
         WHERE entry_id=? AND version_no<=? AND operation_id IN (SELECT value FROM json_each(?)) LIMIT 1`,
      )
      .get(entryId, version.version_no, operationsJson)
  )
    blockers.add("后续操作与保留版本交叉引用，无法截断此历史。");
  if (
    db
      .prepare("SELECT 1 FROM file_operations WHERE entry_id=? LIMIT 1")
      .get(entryId)
  )
    blockers.add("此行程还有未完成的归档文件操作。");
  if (
    db
      .prepare("SELECT 1 FROM archive_entries WHERE path=? AND id<>?")
      .get(target.path, entryId)
  )
    blockers.add(`回退后的路径已被其他行程占用「${target.path}」。`);
  if (
    db
      .prepare(
        "SELECT 1 FROM track_operation_deletions WHERE operation_id IN (SELECT value FROM json_each(?)) LIMIT 1",
      )
      .get(operationsJson)
  )
    blockers.add("后续操作已有跨行程删除记录。");

  // Check both SQL foreign keys and version/snapshot references embedded in history effects.
  const dependencies = db
    .prepare(
      `WITH operations(id) AS (SELECT value FROM json_each(?)),
          versions(id) AS (SELECT value FROM json_each(?)),
          presentations(id) AS (SELECT value FROM json_each(?)),
          retained(id) AS (
            SELECT operation_id FROM track_operation_inputs WHERE version_id IN versions
            UNION SELECT operation_id FROM track_segment_sources WHERE source_version_id IN versions OR version_id IN versions
            UNION SELECT operation_id FROM track_source_locations WHERE version_id IN versions
            UNION SELECT operation_id FROM track_presentations WHERE version_id IN versions
            UNION SELECT id FROM track_operations WHERE json_extract(params_json,'$.operation_id') IN operations
            UNION SELECT operation_id FROM track_operation_effects
             WHERE json_extract(before_json,'$.version_id') IN versions OR json_extract(after_json,'$.version_id') IN versions
                OR json_extract(before_json,'$.presentation_id') IN presentations OR json_extract(after_json,'$.presentation_id') IN presentations
          ), paths(path) AS (
            SELECT a.path FROM track_operation_effects e JOIN archive_entries a ON a.id=e.entry_id
             WHERE e.operation_id IN operations AND e.entry_id<>?
            UNION SELECT a.path FROM track_versions v JOIN archive_entries a ON a.id=v.entry_id
             WHERE v.operation_id IN operations AND v.entry_id<>?
            UNION SELECT a.path FROM track_presentations p JOIN track_versions v ON v.id=p.version_id JOIN archive_entries a ON a.id=v.entry_id
             WHERE p.operation_id IN operations AND v.entry_id<>?
            UNION SELECT coalesce(a.path,'') FROM retained r LEFT JOIN track_operation_effects e ON e.operation_id=r.id
             LEFT JOIN archive_entries a ON a.id=e.entry_id WHERE r.id NOT IN operations
          ) SELECT path FROM paths ORDER BY path`,
    )
    .all(
      operationsJson,
      versionsJson,
      presentationsJson,
      entryId,
      entryId,
      entryId,
    ) as { path: string }[];
  for (const { path } of dependencies)
    blockers.add(
      path
        ? `关联行程「${path}」涉及待删除历史。`
        : "归档中仍有保留操作引用待删除历史。",
    );

  const { entry_id, version_id, presentation_id, generation, sha256 } = current;
  const expected = {
    entry_id,
    version_id,
    presentation_id,
    generation,
    sha256,
  };
  const archive_id = archiveId(db);
  const preview: RollbackPreview = {
    request: {
      operation_id: operationId,
      archive_id,
      expected,
      plan_sha256: hashJson([
        archive_id,
        expected,
        target,
        operationsJson,
        versionsJson,
        presentationsJson,
        [...blockers],
      ]),
    },
    target: {
      path: target.path,
      created_at: selected.created_at,
      title: historyOperation(selected.kind, selected.params_json).title,
    },
    operations: tail.map((row) => ({
      id: row.id,
      created_at: row.created_at,
      title: historyOperation(row.kind, row.params_json).title,
    })),
    versions: versions.length,
    presentations: presentations.length,
    blockers: [...blockers],
  };
  return { preview, target, operationsJson, versionsJson, presentationsJson };
}

export function previewRollback(
  file: string,
  entryId: string,
  operationId: string,
): RollbackPreview {
  return readTransaction(
    file,
    (db) => planRollback(db, entryId, operationId).preview,
  );
}

export function applyRollback(
  file: string,
  input: RollbackApply,
  beforeCommit: () => void = () => {},
): { entry: EntrySnapshot } {
  const request = RollbackApplySchema.parse(input);
  return transaction(file, true, (db) => {
    if (archiveId(db) !== request.archive_id)
      throw new EditError("SOURCE_CHANGED", "轨迹库已切换，请重新检查回退范围");
    const { preview, target, operationsJson, versionsJson, presentationsJson } =
      planRollback(db, request.expected.entry_id, request.operation_id);
    if (
      hashJson(preview.request.expected) !== hashJson(request.expected) ||
      preview.request.plan_sha256 !== request.plan_sha256
    )
      throw new EditError(
        "SOURCE_CHANGED",
        "轨迹或关联历史已变化，请重新检查回退范围",
      );
    if (preview.blockers.length)
      throw new AppError("USER_INPUT", preview.blockers.join("\n"));

    const scope = new Map<string, Set<number>>();
    function collect(table: string, where: string, ids: string) {
      const rows = db
        .prepare(`SELECT rowid FROM ${table} WHERE ${where}`)
        .all(ids) as { rowid: number }[];
      scope.set(table, new Set(rows.map((row) => row.rowid)));
    }
    const inIds = "IN (SELECT value FROM json_each(?))";
    for (const table of [
      "track_segment_sources",
      "track_source_locations",
      "track_operation_inputs",
      "track_operation_effects",
    ])
      collect(table, `operation_id ${inIds}`, operationsJson);
    collect(
      "track_gap_annotations",
      `presentation_id ${inIds}`,
      presentationsJson,
    );
    collect("track_presentations", `id ${inIds}`, presentationsJson);
    collect("track_segments", `version_id ${inIds}`, versionsJson);
    collect("track_versions", `id ${inIds}`, versionsJson);
    collect("track_operations", `id ${inIds}`, operationsJson);
    collect(
      "kml_objects",
      `sha256 IN (SELECT sha256 FROM track_versions WHERE id ${inIds})`,
      versionsJson,
    );

    const entry = { ...target, generation: request.expected.generation + 1 };
    // Move the current pointer without creating an operation or an effect for the rollback itself.
    db.prepare(
      `UPDATE archive_entries SET path=?,category=?,filename_date=?,current_version_id=?,current_presentation_id=?,generation=?
       WHERE id=? AND generation=?`,
    ).run(
      entry.path,
      entry.category,
      entry.filename_date,
      entry.version_id,
      entry.presentation_id,
      entry.generation,
      entry.entry_id,
      request.expected.generation,
    );
    withDeletionScope(db, scope, () => {
      for (const table of [
        "track_gap_annotations",
        "track_segment_sources",
        "track_source_locations",
        "track_operation_inputs",
        "track_operation_effects",
        "track_presentations",
        "track_segments",
        "track_versions",
        "track_operations",
      ])
        deleteScopedRows(db, table, scope.get(table)!);
      deleteUnusedObjects(db, scope.get("kml_objects")!);
    });
    if ((db.pragma("foreign_key_check") as unknown[]).length)
      throw new AppError("TOOL", "回退后会留下无效引用");
    beforeCommit();
    return { entry };
  });
}

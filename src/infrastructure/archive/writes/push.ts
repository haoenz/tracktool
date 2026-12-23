import Database from "better-sqlite3";
import path from "node:path";
import type { ArchiveRequest, ArchiveResult } from "../../../domain/archive.js";
import { memberDate } from "../../../domain/archive.js";
import { AppError } from "../../../domain/errors.js";
import { resolvePath } from "../../paths.js";
import { connect, readTransaction } from "../database.js";
import { planPush, readPushSource } from "../import-plan.js";
import { addVersionedEntry, archiveId } from "../versions.js";
import type { FaultHook } from "./faults.js";

export async function pushEntries(
  fault: FaultHook,
  request: Extract<ArchiveRequest, { kind: "push" }>,
  checkCancellation: () => void = () => {},
): Promise<ArchiveResult> {
  const prepare = (db: Database.Database) => {
    const plan = planPush(db, request.entries, checkCancellation);
    const skipped: string[] = [];
    for (const [index, decision] of plan.entries()) {
      const { member } = request.entries[index]!;
      if (decision.status === "conflict")
        throw new AppError(
          "USER_INPUT",
          `轨迹路径冲突；源文件已保留：${member}`,
        );
      if (decision.status === "duplicate")
        skipped.push(`「${path.basename(member)}」${decision.reason}`);
    }
    const count = plan.length - skipped.length;
    const message = [
      `${request.preview ? "预计" : "已"}新增 ${count} 条轨迹，跳过 ${skipped.length} 个重复文件`,
      ...skipped,
    ].join("\n");
    return { plan, result: { count, message } };
  };
  if (request.preview)
    return readTransaction(request.database, (db) => prepare(db).result);
  const db = connect(request.database, true);
  try {
    const { plan, result } = prepare(db);
    const imported: NonNullable<ArchiveResult["imported"]> = {
      archiveId: archiveId(db),
      entries: [],
    };
    for (const [index, input] of request.entries.entries()) {
      checkCancellation();
      memberDate(input.member, true);
      const bytes = readPushSource(input.source, input.sha256);
      const decision = plan[index]!;
      if (decision.status === "duplicate") {
        const { match, reason, duplicate } = decision;
        imported.entries.push({
          id: "id" in match ? match.id : imported.entries[match.index]!.id,
          created: false,
          reason,
          duplicate,
          ...("active" in match && !match.active ? { inactive: true } : {}),
        });
        continue;
      }
      const entry = addVersionedEntry(db, input.member, bytes, input.category, {
        container: resolvePath(input.source),
        member: null,
        display_name: path.basename(input.source),
        source_role: "imported_file",
        evidence: {},
      });
      const valid = db
        .prepare(
          "SELECT 1 FROM archive_entries e JOIN track_segments s ON s.version_id=e.current_version_id WHERE e.id=? AND s.point_count>0 LIMIT 1",
        )
        .get(entry.id);
      if (!valid)
        throw new AppError("USER_INPUT", `无有效轨迹点：${input.source}`);
      imported.entries.push({ id: entry.id, created: true });
      await fault("push-entry-written");
    }
    await fault("push-before-commit");
    checkCancellation();
    db.exec("COMMIT");
    return { ...result, imported };
  } finally {
    if (db.inTransaction) db.exec("ROLLBACK");
    db.close();
  }
}

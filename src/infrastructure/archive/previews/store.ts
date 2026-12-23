import Database from "better-sqlite3";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { AppError } from "../../../domain/errors.js";
import type { EditRequest } from "../../../shared/track-edit.js";
import type { TaskLease } from "../../../services/work-ports.js";
import { digest } from "../../durable-files.js";
import { readTransaction } from "../database.js";
import { canonical, hashJson } from "../identity.js";
import { archiveId } from "../versions.js";
import {
  type Artifact,
  type Manifest,
  SPLIT_JOURNEY_ALGORITHM,
  fail,
} from "./model.js";

/** Immutable, hashed preview manifests and bounded KML blobs live in the task state DB, never in the archive. */
export class PreviewStore {
  private db: Database.Database;
  constructor(
    readonly file: string,
    private now = () => Date.now(),
    readonly = false,
  ) {
    if (readonly) {
      this.db = new Database(file, { readonly: true, fileMustExist: true });
      return;
    }
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    this.db.pragma("journal_mode=WAL");
    this.db.pragma("synchronous=FULL");
    this.db.pragma("busy_timeout=5000");
    this.db.exec(
      "CREATE TABLE IF NOT EXISTS edit_previews(id TEXT PRIMARY KEY,archive_id TEXT NOT NULL,expires_at INTEGER NOT NULL,sha256 TEXT NOT NULL,manifest TEXT NOT NULL); CREATE TABLE IF NOT EXISTS edit_preview_objects(preview_id TEXT NOT NULL,ordinal INTEGER NOT NULL,raw BLOB NOT NULL,PRIMARY KEY(preview_id,ordinal));",
    );
  }
  close() {
    this.db.close();
  }

  hasRequest(id: string, request: EditRequest) {
    const prior = this.db
      .prepare("SELECT manifest FROM edit_previews WHERE id=?")
      .get(id) as { manifest: string } | undefined;
    if (prior) {
      if (
        canonical((JSON.parse(prior.manifest) as Manifest).request) !==
        canonical(request)
      )
        fail("IDEMPOTENCY_CONFLICT", "预览标识已用于其他请求");

      return true;
    }
    return false;
  }

  save(manifest: Manifest, artifacts: Artifact[]) {
    const { preview_id: id, objects, request } = manifest;
    const sha = hashJson(manifest);
    this.db
      .transaction(() => {
        this.db
          .prepare(
            "DELETE FROM edit_preview_objects WHERE preview_id IN (SELECT id FROM edit_previews WHERE expires_at<?)",
          )
          .run(this.now());
        this.db
          .prepare("DELETE FROM edit_previews WHERE expires_at<?")
          .run(this.now());
        const { bytes } = this.db
          .prepare(
            "SELECT coalesce(sum(length(raw)),0) bytes FROM edit_preview_objects",
          )
          .get() as { bytes: number };
        if (
          bytes + objects.reduce((n, o) => n + o.size, 0) >
          1024 * 1024 * 1024
        )
          throw new AppError(
            "USER_INPUT",
            "未过期预览已占用 1 GiB，请稍后或清理预览状态后重试",
          );
        this.db
          .prepare("INSERT INTO edit_previews VALUES (?,?,?,?,?)")
          .run(
            id,
            request.archive_id,
            Date.parse(manifest.expires_at),
            sha,
            canonical(manifest),
          );
        artifacts.forEach((a, i) =>
          this.db
            .prepare("INSERT INTO edit_preview_objects VALUES (?,?,?)")
            .run(id, i, a.raw),
        );
      })
      .immediate();
    return sha;
  }
  read(file: string, id: string, expected?: string) {
    const row = this.db
      .prepare("SELECT manifest,sha256 FROM edit_previews WHERE id=?")
      .get(id) as { manifest: string; sha256: string } | undefined;
    if (!row) fail("PREVIEW_EXPIRED", "预览不存在或已清理，请重新预览");
    const m = JSON.parse(row.manifest) as Manifest;
    if (
      hashJson(m) !== row.sha256 ||
      (expected && expected !== row.sha256) ||
      m.preview_id !== id
    )
      fail("PREVIEW_CHANGED", "预览清单校验失败");
    readTransaction(file, (db) => {
      if (archiveId(db) !== m.archive_id)
        fail("SOURCE_CHANGED", "轨迹库已切换");
    });
    if (Date.parse(m.expires_at) < this.now())
      fail("PREVIEW_EXPIRED", "预览已过期，请重新预览");
    if (m.algorithm_version !== "edit-preview-v2")
      fail("PREVIEW_CHANGED", "编辑规则已更新，请重新预览");
    if (
      m.request.operation.kind === "split_journey" &&
      m.publish?.algorithm_version !== SPLIT_JOURNEY_ALGORITHM
    )
      fail("PREVIEW_CHANGED", "行程拆分规则已更新，请重新预览");
    return { m, sha: row.sha256 };
  }
  object(id: string, index: number, m: Manifest): Uint8Array {
    const expected = m.objects[index],
      row = this.db
        .prepare(
          "SELECT raw FROM edit_preview_objects WHERE preview_id=? AND ordinal=?",
        )
        .get(id, index) as { raw: Buffer } | undefined;
    if (
      !expected ||
      !row ||
      row.raw.length !== expected.size ||
      digest(row.raw) !== expected.sha256
    )
      fail("PREVIEW_CHANGED", "预览 KML 产物校验失败");
    return row.raw;
  }

  requireOwner(lease: TaskLease) {
    const owned = this.db
      .prepare(
        `SELECT 1 FROM tasks WHERE id=? AND owner=? AND status='running'
        AND lease>=? AND json_extract(body,'$.cancelRequested')=0`,
      )
      .get(lease.id, lease.owner, this.now());
    if (!owned) throw new AppError("CANCELLED", "编辑任务已取消或租约已失效");
  }
}

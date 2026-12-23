import { AppError } from "../../../domain/errors.js";
import { MAX_KML_BYTES } from "../../../domain/trackdata.js";
import type { EditPreview, EntrySnapshot } from "../../../shared/track-edit.js";
import { digest } from "../../durable-files.js";
import { readTransaction } from "../database.js";
import { canonical } from "../identity.js";
import { versionInput } from "../track-reader.js";
import type { PublishRequest } from "../versions.js";
import {
  type Artifact,
  type TargetRequest,
  type Operation,
  type PreparedEdit,
  noChanges,
  checkArtifacts,
  fail,
} from "./model.js";

export function restoreGroup(
  file: string,
  operationId: string,
  before: EntrySnapshot[],
): PreparedEdit {
  const artifacts: Artifact[] = [],
    changes: EditPreview["changes"] = [];
  readTransaction(file, (db) => {
    if (
      db
        .prepare("SELECT 1 FROM track_operation_deletions WHERE operation_id=?")
        .get(operationId)
    )
      fail("RESTORE_DEPENDENCY_CHANGED", "组内条目已被删除，无法撤销");
    const effects = db
      .prepare(
        "SELECT entry_id,before_json,after_json FROM track_operation_effects WHERE operation_id=? ORDER BY entry_id",
      )
      .all(operationId) as {
      entry_id: string;
      before_json: string | null;
      after_json: string;
    }[];
    if (
      !effects.length ||
      effects.length !== before.length ||
      new Set(before.map((e) => e.entry_id)).size !== effects.length
    )
      fail("RESTORE_DEPENDENCY_CHANGED", "撤销必须包含完整操作组");
    for (const e of effects) {
      const current = before.find((b) => b.entry_id === e.entry_id);
      if (
        !current ||
        canonical(current) !== canonical(JSON.parse(e.after_json))
      )
        fail(
          "RESTORE_DEPENDENCY_CHANGED",
          "组内轨迹已被后续修改，无法整组撤销",
        );
      const restored = e.before_json
        ? (JSON.parse(e.before_json) as EntrySnapshot)
        : { ...current, state: "source_only" as const };
      const size = db
        .prepare(
          "SELECT o.raw_size FROM kml_objects o JOIN track_versions v ON v.sha256=o.sha256 WHERE v.id=?",
        )
        .get(restored.version_id) as { raw_size: number } | undefined;
      if (
        !size ||
        artifacts.reduce((n, a) => n + a.raw.length, 0) + size.raw_size >
          MAX_KML_BYTES
      )
        throw new AppError("USER_INPUT", "恢复组输入不存在或总量超过 128 MiB");
      const source = versionInput(
        db,
        restored.entry_id,
        restored.version_id,
        restored.presentation_id,
      );
      artifacts.push({
        ...source,
        path: restored.path,
        state: restored.state,
      });
      changes.push(noChanges());
      checkArtifacts(artifacts);
    }
  });

  return { artifacts, changes };
}
export function restoreVersion(
  file: string,
  id: string,
  request: TargetRequest,
  op: Operation<"restore_version">,
  entry: EntrySnapshot,
): PreparedEdit {
  if (request.sources.length)
    throw new AppError("USER_INPUT", "恢复版本不接受额外来源");
  const source = readTransaction(file, (db) =>
    versionInput(
      db,
      request.target.entry_id,
      op.version_id,
      op.presentation_id,
    ),
  );
  const publish: PublishRequest = {
    archive_id: request.archive_id,
    request_key: id,
    kind: "restore",
    algorithm_version: "restore-version-v2",
    params: { operation: op },
    inputs: [request.target],
    historical_inputs: [
      { version_id: op.version_id, sha256: digest(source.raw) },
    ],
    outputs: [
      {
        kind: "version",
        entry_id: request.target.entry_id,
        path: entry.path,
        category: entry.category,
        raw: source.raw,
        settings: source.settings,
        segment_ids: source.segments.map((s) => s.segment_id),
        source_kinds: Object.fromEntries(
          source.segments.map((s) => [s.ordinal, s.source_kind]),
        ),
        sources: source.segments.map((s) => ({
          ordinal: s.ordinal,
          source_version_id: source.version_id,
          source_segment_id: s.segment_id,
          start: 0,
          end_exclusive: s.point_count,
          evidence_kind: "exact",
          evidence: { restored: true },
        })),
      },
    ],
  };

  return {
    publish,
    artifacts: [{ ...source, path: entry.path, state: "active" }],
    changes: [noChanges()],
  };
}

import { annotatedSettings } from "../gap-annotations.js";
import type Database from "better-sqlite3";
import type { Category } from "../../../domain/archive.js";
import { AppError } from "../../../domain/errors.js";
import {
  validatePresentation,
  type EntrySnapshot,
  type SegmentManifest,
  type VersionRef,
} from "../../../domain/track-version.js";
import { rawObject } from "../database.js";
import { canonical, hashJson, stableId } from "../identity.js";

import type { PublishResult } from "./model.js";
import {
  checkRef,
  checkDeletedOperation,
  replay,
  requireArchive,
  operationEffects,
} from "./queries.js";
import { insertOperation, publishEntry } from "./records.js";
import { publishVersions } from "./publish.js";

export function restoreVersion(
  db: Database.Database,
  archive: string,
  ref: VersionRef,
  targetVersion: string,
  targetPresentation: string,
  requestKey: string,
): PublishResult {
  requireArchive(db, archive);
  const target = db
    .prepare(
      `SELECT v.*,p.settings_json FROM track_versions v JOIN track_presentations p ON p.version_id=v.id WHERE v.id=? AND v.entry_id=? AND p.id=?`,
    )
    .get(targetVersion, ref.entry_id, targetPresentation) as
    | {
        sha256: string;
        path: string;
        category: Category | null;
        settings_json: string;
      }
    | undefined;
  if (!target) throw new AppError("USER_INPUT", "恢复目标不属于该行程或版本");
  const segments = db
    .prepare(
      "SELECT segment_id,ordinal,source_kind FROM track_segments WHERE version_id=? ORDER BY ordinal",
    )
    .all(targetVersion) as {
    segment_id: string;
    ordinal: number;
    source_kind: SegmentManifest["source_kind"];
  }[];
  const operation = stableId(`${archive}:operation:${requestKey}`),
    version = stableId(`${operation}:version:0`);
  const ids = new Map(
    segments.map((s) => [
      s.segment_id,
      stableId(`${version}:segment:${s.ordinal}`),
    ]),
  );
  const settings = validatePresentation(
    annotatedSettings(db, targetPresentation, target.settings_json),
    segments.map((s) => s.segment_id),
  );
  return publishVersions(db, {
    archive_id: archive,
    request_key: requestKey,
    kind: "restore",
    algorithm_version: "restore-version-v1",
    params: {
      version_id: targetVersion,
      presentation_id: targetPresentation,
    },
    inputs: [ref],
    historical_inputs: [{ version_id: targetVersion, sha256: target.sha256 }],
    outputs: [
      {
        kind: "version",
        entry_id: ref.entry_id,
        raw: rawObject(db, target.sha256),
        path: target.path,
        category: target.category,
        source_kinds: Object.fromEntries(
          segments.map((s) => [s.ordinal, s.source_kind]),
        ),
        sources: segments.map((s) => ({
          ordinal: s.ordinal,
          source_version_id: targetVersion,
          source_segment_id: s.segment_id,
          evidence_kind: "exact",
          evidence: { restored: true },
        })),
        settings: {
          ...settings,
          order: settings.order.map((id) => ids.get(id)!),
          ignored: settings.ignored.map((id) => ids.get(id)!),
          gaps: settings.gaps.map((e) => ({
            ...e,
            from: ids.get(e.from)!,
            to: ids.get(e.to)!,
          })),
        },
      },
    ],
  });
}
export function restoreGroup(
  db: Database.Database,
  archive: string,
  operationId: string,
  requestKey: string,
  expected: VersionRef[],
  context:
    { preview_id: string; preview_sha256: string } | undefined = undefined,
): PublishResult {
  requireArchive(db, archive);
  const hash = hashJson({
    archive,
    operationId,
    requestKey,
    expected,
    ...(context ? { context } : {}),
  });
  const prior = replay(db, requestKey, hash);
  if (prior) return prior;
  checkDeletedOperation(db, operationId);
  const effects = operationEffects(db, operationId);
  if (
    !effects.length ||
    effects.length !== expected.length ||
    new Set(expected.map((e) => e.entry_id)).size !== effects.length
  )
    throw new AppError("USER_INPUT", "恢复需要完整的操作组");
  const current = new Map(
    expected.map((ref) => [ref.entry_id, checkRef(db, ref)]),
  );
  const restored = effects.map((effect) => {
    const old = current.get(effect.entry_id),
      applied = JSON.parse(effect.after_json) as EntrySnapshot;
    if (!old || canonical(old) !== canonical(applied))
      throw new AppError("USER_INPUT", "操作组已变化，无法安全恢复");
    const value = effect.before_json
      ? (JSON.parse(effect.before_json) as EntrySnapshot)
      : { ...old, state: "source_only" as const };
    return { old, entry: { ...value, generation: old.generation + 1 } };
  });
  const operation = stableId(`${archive}:operation:${requestKey}`),
    result = {
      operation_id: operation,
      entries: restored.map((r) => r.entry),
    };
  insertOperation(db, {
    id: operation,
    kind: "restore",
    params: { operation_id: operationId, ...context },
    algorithm_version: "restore-v1",
    created_at: new Date().toISOString(),
    request_key: requestKey,
    request_sha256: hash,
    result,
  });
  [
    ...new Set(restored.flatMap((r) => [r.old.version_id, r.entry.version_id])),
  ].forEach((version, i) =>
    db
      .prepare("INSERT INTO track_operation_inputs VALUES (?,?,?,?)")
      .run(operation, version, "restore", i),
  );
  for (const { old, entry } of restored)
    publishEntry(db, entry, old, operation);
  return result;
}

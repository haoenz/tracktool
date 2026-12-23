import { annotatedSettings } from "./gap-annotations.js";
import type Database from "better-sqlite3";
import { AppError } from "../../domain/errors.js";
import {
  bindSegments,
  evaluatePresentation,
} from "../../domain/presentation.js";
import type { SegmentInput } from "../../domain/segment-edit.js";
import { validatePresentation } from "../../domain/track-version.js";
import { missingAltitudePoints } from "../../domain/trackdata.js";
import type {
  EditGeometry,
  EntrySnapshot,
  SegmentManifest,
  TrackDetail,
  VersionSummary,
} from "../../shared/track-edit.js";
import type { XmlPort } from "../../services/ports.js";
import { rawObject, readTransaction } from "./database.js";
import {
  displayedEndpointLocations,
  endpointLocations,
} from "./endpoint-locations.js";
import { presentationDigest } from "./identity.js";
import { archiveId, currentEntry } from "./versions.js";

export type VersionInputMeta = {
  version_id: string;
  sha256: string;
  segments: SegmentManifest[];
  settings: SegmentInput["settings"];
};
/** Everything a caller needs except the original bytes, which the archive
 * worker can inflate off the HTTP event loop. */
export function versionInputMeta(
  db: Database.Database,
  entryId: string,
  versionId: string,
  presentationId: string,
): VersionInputMeta {
  const row = db
    .prepare(
      "SELECT v.sha256,v.manifest_status,p.settings_json,p.settings_sha256 FROM track_versions v JOIN track_presentations p ON p.version_id=v.id WHERE v.id=? AND v.entry_id=? AND p.id=?",
    )
    .get(versionId, entryId, presentationId) as
    | {
        sha256: string;
        manifest_status: string;
        settings_json: string;
        settings_sha256: string;
      }
    | undefined;
  if (!row || row.manifest_status !== "ready")
    throw new AppError("USER_INPUT", "来源版本或段清单不可用");
  const segments = segmentRows(db, versionId);
  const settings = validatePresentation(
    annotatedSettings(db, presentationId, row.settings_json),
    segments.map((s) => s.segment_id),
  );
  if (presentationDigest(settings) !== row.settings_sha256)
    throw new AppError("USER_INPUT", "展示设置校验失败");
  return {
    version_id: versionId,
    sha256: row.sha256,
    segments,
    settings,
  };
}
export function versionInput(
  db: Database.Database,
  entryId: string,
  versionId: string,
  presentationId: string,
): SegmentInput {
  const { sha256, ...meta } = versionInputMeta(
    db,
    entryId,
    versionId,
    presentationId,
  );
  return { ...meta, raw: rawObject(db, sha256) };
}
function segmentRows(
  db: Database.Database,
  versionId: string,
): SegmentManifest[] {
  return (
    db
      .prepare(
        "SELECT segment_id,ordinal,locator_json,geometry_kind,source_kind,point_count,time_status FROM track_segments WHERE version_id=? ORDER BY ordinal",
      )
      .all(versionId) as (Omit<SegmentManifest, "locator"> & {
      locator_json: string;
    })[]
  ).map(({ locator_json, ...s }) => ({
    ...s,
    locator: JSON.parse(locator_json) as number[],
  }));
}
export function trackCatalog(file: string, search = "", cursor = 0) {
  return readTransaction(file, (db) => {
    const rows = db
      .prepare(
        "SELECT id,path FROM archive_entries WHERE state='active' AND instr(lower(path),lower(?))>0 ORDER BY path LIMIT 201 OFFSET ?",
      )
      .all(search, cursor) as { id: string; path: string }[];
    return {
      archive_id: archiveId(db),
      entries: rows.slice(0, 200),
      next_cursor: rows.length > 200 ? cursor + 200 : null,
    };
  });
}
export function trackDetail(
  file: string,
  entryId: string,
  versionId?: string,
  presentationId?: string,
  cursor = 0,
): TrackDetail {
  return readTransaction(file, (db) => {
    const entry = currentEntry(db, entryId),
      version = versionId ?? entry.version_id;
    const row = db
      .prepare(
        "SELECT sha256,manifest_status,manifest_error FROM track_versions WHERE entry_id=? AND id=?",
      )
      .get(entryId, version) as
      | {
          sha256: string;
          manifest_status: string;
          manifest_error: string | null;
        }
      | undefined;
    if (!row) throw new AppError("USER_INPUT", "版本不存在");
    const { sha256, ...manifest } = row;
    const selected =
      presentationId ??
      (version === entry.version_id
        ? entry.presentation_id
        : (
            db
              .prepare(
                "SELECT id FROM track_presentations WHERE version_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1",
              )
              .get(version) as { id: string }
          ).id);
    const p = db
      .prepare(
        "SELECT settings_json,settings_sha256 FROM track_presentations WHERE id=? AND version_id=?",
      )
      .get(selected, version) as
      { settings_json: string; settings_sha256: string } | undefined;
    if (!p) throw new AppError("USER_INPUT", "展示快照不属于该版本");
    const segments = segmentRows(db, version),
      settings = validatePresentation(
        annotatedSettings(db, selected, p.settings_json),
        segments.map((s) => s.segment_id),
      );
    if (presentationDigest(settings) !== p.settings_sha256)
      throw new AppError("USER_INPUT", "展示设置校验失败");
    return {
      archive_id: archiveId(db),
      entry,
      settings,
      endpoint_locations:
        manifest.manifest_status === "ready"
          ? displayedEndpointLocations(
              db,
              { entry_id: entryId, presentation_id: selected, sha256 },
              () => ({ segments, settings }),
            )
          : endpointLocations(db, selected),
      segments: segments.slice(cursor, cursor + 500),
      next_cursor: segments.length > cursor + 500 ? cursor + 500 : null,
      ...manifest,
    };
  });
}
export function trackHistory(file: string, entryId: string, cursor = 0) {
  return readTransaction(file, (db) => {
    currentEntry(db, entryId);
    // Limit each snapshot list inside the subquery so it cannot inflate the version page.
    const rows = db
      .prepare(
        `SELECT v.id,v.version_no,v.created_at,v.origin,v.operation_id,v.sha256,
          (SELECT json_group_array(json_object('id',p.id,'created_at',p.created_at))
           FROM (SELECT id,created_at FROM track_presentations
                 WHERE version_id=v.id ORDER BY created_at DESC,rowid DESC LIMIT 100) p
          ) AS snapshots
         FROM track_versions v WHERE v.entry_id=?
         ORDER BY v.version_no DESC LIMIT 51 OFFSET ?`,
      )
      .all(entryId, cursor) as (Omit<VersionSummary, "presentations"> & {
      snapshots: string;
    })[];
    return {
      versions: rows.slice(0, 50).map(({ snapshots, ...v }) => ({
        ...v,
        presentations: JSON.parse(snapshots) as VersionSummary["presentations"],
      })),
      next_cursor: rows.length > 50 ? cursor + 50 : null,
    };
  });
}
export function trackTimeline(file: string, entryId: string, cursor = 0) {
  return readTransaction(file, (db) => {
    const current = currentEntry(db, entryId);
    const latest = db
      .prepare(
        `SELECT max(json_extract(after_json,'$.generation')) AS generation
      FROM track_operation_effects WHERE entry_id=?`,
      )
      .get(entryId) as { generation: number | null };
    const rows = db
      .prepare(
        `SELECT o.id,o.kind,o.created_at,o.params_json,e.after_json
      FROM track_operation_effects e JOIN track_operations o ON o.id=e.operation_id
      WHERE e.entry_id=? ORDER BY json_extract(e.after_json,'$.generation') DESC,o.rowid DESC LIMIT 51 OFFSET ?`,
      )
      .all(entryId, cursor) as {
      id: string;
      kind: string;
      created_at: string;
      params_json: string;
      after_json: string;
    }[];
    return {
      events: rows.slice(0, 50).map((row) => {
        const after = JSON.parse(row.after_json) as EntrySnapshot;
        return {
          id: row.id,
          ...historyOperation(row.kind, row.params_json),
          created_at: row.created_at,
          after,
          current:
            after.generation === latest.generation &&
            after.version_id === current.version_id &&
            after.presentation_id === current.presentation_id,
        };
      }),
      next_cursor: rows.length > 50 ? cursor + 50 : null,
    };
  });
}

export function historyOperation(operation: string, params: string) {
  const labels: Record<string, string> = {
    import: "导入轨迹",
    push: "导入轨迹",
    split_segment: "断开轨迹",
    prune: "删除轨迹点",
    fill_altitude: "填充高程",
    set_tag: "修改活动标签",
    draw: "插入手绘轨迹",
    split_journey: "拆成独立行程",
    presentation: "调整显示",
    restore_version: "恢复历史状态",
    restore_group: "撤销拆分",
    restore: "恢复历史状态",
    compose: "组合轨迹片段",
    source_link: "补充来源信息",
    reindex_manifest: "更新轨迹片段信息",
  };
  const op = JSON.parse(params).operation;
  const kind = op?.kind ?? operation;
  return {
    kind,
    title:
      kind === "set_tag" && op?.tag
        ? `修改活动标签为 ${op.tag}`
        : (labels[kind] ?? "更新轨迹"),
  };
}
export function operationDetail(file: string, id: string) {
  return readTransaction(file, (db) => {
    const op = db
      .prepare(
        "SELECT id,kind,params_json,created_at FROM track_operations WHERE id=?",
      )
      .get(id) as
      | { id: string; kind: string; params_json: string; created_at: string }
      | undefined;
    if (!op) throw new AppError("USER_INPUT", "操作不存在");
    const effects = (
      db
        .prepare(
          "SELECT entry_id,before_json,after_json FROM track_operation_effects WHERE operation_id=? ORDER BY entry_id",
        )
        .all(id) as {
        entry_id: string;
        before_json: string | null;
        after_json: string;
      }[]
    ).map((e) => ({
      entry_id: e.entry_id,
      before: e.before_json ? JSON.parse(e.before_json) : null,
      after: JSON.parse(e.after_json),
    }));
    const deleted = !!db
      .prepare(
        "SELECT 1 FROM track_operation_deletions WHERE operation_id=? LIMIT 1",
      )
      .get(id);
    return { archive_id: archiveId(db), ...op, effects, deleted };
  });
}
export async function inputGeometry(
  xml: XmlPort,
  input: SegmentInput,
  signal?: AbortSignal,
  raw = false,
): Promise<EditGeometry> {
  const data = (
    await xml.run(input.raw, { kind: "tracks", source: "edit-preview" }, signal)
  ).tracks!;
  const segments = bindSegments(data, input.segments);
  const display = evaluatePresentation(segments, input.settings);
  return {
    segments: (raw ? segments : display.segments).map((s) => ({
      segment_id: s.segment_id,
      coordinates: Array.from(
        s.longitude,
        (lon, i) => [lon, s.latitude[i]!] as [number, number],
      ),
      missing_altitude_points: missingAltitudePoints([s]),
      ...(raw && s.time_us
        ? { time_us: Array.from(s.time_us, (t) => Number(t)) }
        : {}),
    })),
    connections: display.connections.map((c) => c.coordinates),
    missing_altitude_points: missingAltitudePoints(segments),
  };
}

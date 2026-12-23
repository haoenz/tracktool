import { AppError } from "../../domain/errors.js";
import type { VersionRef } from "../../domain/track-version.js";
import { readTransaction } from "./database.js";
import { versionInputMeta } from "./track-reader.js";
import {
  archiveId,
  checkRef,
  currentEntry,
  versionDigest,
} from "./versions/queries.js";

export function historicalDigest(
  file: string,
  entryId: string,
  versionId: string,
) {
  return readTransaction(file, (db) => versionDigest(db, entryId, versionId));
}

export function tagDigest(file: string, entryId: string, versionId: string) {
  return readTransaction(file, (db) => {
    currentEntry(db, entryId);
    return versionDigest(db, entryId, versionId, "轨迹版本不存在");
  });
}

export function geometryMeta(
  file: string,
  entryId: string,
  versionId?: string,
  presentationId?: string,
) {
  return readTransaction(file, (db) => {
    const entry = currentEntry(db, entryId);
    const selected = presentationId ?? entry.presentation_id;
    return {
      archiveId: archiveId(db),
      presentationId: selected,
      meta: versionInputMeta(
        db,
        entry.entry_id,
        versionId ?? entry.version_id,
        selected,
      ),
    };
  });
}

export function detectionMeta(
  file: string,
  archive: string,
  target: VersionRef,
) {
  return readTransaction(file, (db) => {
    if (archiveId(db) !== archive)
      throw new AppError("USER_INPUT", "轨迹库已切换");
    checkRef(db, target);
    return versionInputMeta(
      db,
      target.entry_id,
      target.version_id,
      target.presentation_id,
    );
  });
}

export function trackSources(file: string, entryId: string, cursor: number) {
  return readTransaction(file, (db) => {
    currentEntry(db, entryId);
    const locations = db
      .prepare(
        "SELECT l.* FROM track_source_locations l JOIN track_versions v ON v.id=l.version_id WHERE v.entry_id=? ORDER BY l.rowid LIMIT 101 OFFSET ?",
      )
      .all(entryId, cursor);
    const lineage = db
      .prepare(
        "SELECT s.*,v.entry_id AS source_entry_id FROM track_segment_sources s JOIN track_versions o ON o.id=s.version_id JOIN track_versions v ON v.id=s.source_version_id WHERE o.entry_id=? ORDER BY s.rowid LIMIT 101 OFFSET ?",
      )
      .all(entryId, cursor);
    return {
      locations: locations.slice(0, 100),
      lineage: lineage.slice(0, 100),
      next_cursor:
        locations.length > 100 || lineage.length > 100 ? cursor + 100 : null,
    };
  });
}

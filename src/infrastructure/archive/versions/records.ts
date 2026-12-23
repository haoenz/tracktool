import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { deflateSync } from "node:zlib";
import { AppError } from "../../../domain/errors.js";
import {
  validatePresentation,
  type EntrySnapshot,
  type Manifest,
  type OperationKind,
  type Presentation,
} from "../../../domain/track-version.js";
import { MAX_KML_BYTES } from "../../../domain/trackdata.js";
import type { TrackAnalysis } from "../../../shared/track-analysis.js";
import { writeAnalysis } from "../analysis-cache.js";
import { analyzeOnIngest } from "../analysis-ingest.js";
import { canonical, presentationDigest } from "../identity.js";

import type { PublishResult, SourceLocation } from "./model.js";

export function insertOperation(
  db: Database.Database,
  value: {
    id: string;
    kind: OperationKind;
    params: Record<string, unknown>;
    algorithm_version: string;
    created_at: string;
    request_key: string;
    request_sha256: string;
    result: PublishResult;
  },
): void {
  db.prepare("INSERT INTO track_operations VALUES (?,?,?,?,?,?,?,?)").run(
    value.id,
    value.kind,
    canonical(value.params),
    value.algorithm_version,
    value.created_at,
    value.request_key,
    value.request_sha256,
    canonical(value.result),
  );
}
export function insertVersion(
  db: Database.Database,
  entry: EntrySnapshot,
  operation: string,
  created: string,
  raw: Uint8Array,
  manifest: Manifest,
  origin: "imported" | "derived",
  versionNo: number,
  analysis?: TrackAnalysis,
): void {
  if (raw.length > MAX_KML_BYTES)
    throw new AppError("USER_INPUT", "KML 超过 128 MiB 限制");
  if (!db.prepare("SELECT 1 FROM kml_objects WHERE sha256=?").get(entry.sha256))
    db.prepare("INSERT INTO kml_objects VALUES (?,'zlib',?,?)").run(
      entry.sha256,
      raw.length,
      deflateSync(raw),
    );
  if (analysis) writeAnalysis(db, entry.sha256, analysis);
  else if (manifest.status === "ready") analyzeOnIngest(db, entry.sha256, raw);
  db.prepare("INSERT INTO track_versions VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run(
    entry.version_id,
    entry.entry_id,
    versionNo,
    entry.sha256,
    operation,
    created,
    entry.path,
    entry.category,
    entry.filename_date,
    origin,
    manifest.status,
    manifest.error,
  );
  const statement = db.prepare(
    "INSERT INTO track_segments VALUES (?,?,?,?,1,?,?,?,?)",
  );
  for (const s of manifest.segments)
    statement.run(
      entry.version_id,
      s.segment_id,
      s.ordinal,
      canonical(s.locator),
      s.geometry_kind,
      s.source_kind,
      s.point_count,
      s.time_status,
    );
}
export function insertPresentation(
  db: Database.Database,
  entry: EntrySnapshot,
  operation: string,
  created: string,
  settings: Presentation,
): void {
  const ids = (
    db
      .prepare(
        "SELECT segment_id FROM track_segments WHERE version_id=? ORDER BY ordinal",
      )
      .all(entry.version_id) as { segment_id: string }[]
  ).map((s) => s.segment_id);
  const value = validatePresentation(settings, ids);
  // Insert annotations before sealing the immutable snapshot.
  for (const gap of value.gaps)
    db.prepare("INSERT INTO track_gap_annotations VALUES (?,?,?,?,?)").run(
      entry.presentation_id,
      entry.version_id,
      gap.from,
      gap.to,
      gap.reason,
    );
  const stored = {
    schema: value.schema,
    order: value.order,
    ignored: value.ignored,
  };
  db.prepare("INSERT INTO track_presentations VALUES (?,?,?,?,?,?)").run(
    entry.presentation_id,
    entry.version_id,
    operation,
    created,
    canonical(stored),
    presentationDigest(value),
  );
}
export function publishEntry(
  db: Database.Database,
  entry: EntrySnapshot,
  before: EntrySnapshot | null,
  operation: string,
): void {
  if (before)
    db.prepare(
      `UPDATE archive_entries SET path=?,category=?,filename_date=?,current_version_id=?,current_presentation_id=?,state=?,generation=? WHERE id=? AND generation=?`,
    ).run(
      entry.path,
      entry.category,
      entry.filename_date,
      entry.version_id,
      entry.presentation_id,
      entry.state,
      entry.generation,
      entry.entry_id,
      before.generation,
    );
  else
    db.prepare("INSERT INTO archive_entries VALUES (?,?,?,?,?,?,?,?)").run(
      entry.entry_id,
      entry.path,
      entry.category,
      entry.filename_date,
      entry.version_id,
      entry.presentation_id,
      entry.state,
      entry.generation,
    );
  db.prepare("INSERT INTO track_operation_effects VALUES (?,?,?,?)").run(
    operation,
    entry.entry_id,
    before ? canonical(before) : null,
    canonical(entry),
  );
}
export function insertLocation(
  db: Database.Database,
  entry: EntrySnapshot,
  operation: string,
  location: SourceLocation,
): void {
  db.prepare(
    "INSERT INTO track_source_locations VALUES (?,?,?,?,?,?,?,?,?)",
  ).run(
    randomUUID(),
    operation,
    entry.version_id,
    entry.sha256,
    location.container,
    location.member,
    location.display_name,
    location.source_role,
    canonical(location.evidence),
  );
}

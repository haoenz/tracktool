import type {
  PointRange,
  SegmentEditResult,
  SegmentInput,
  SegmentLineage,
} from "../../../domain/segment-edit.js";
import {
  validatePresentation,
  type SegmentManifest,
} from "../../../domain/track-version.js";
import { MAX_KML_BYTES, MAX_POINTS } from "../../../domain/trackdata.js";
import { resolvedEdges } from "../../../domain/presentation.js";
import { readManifest } from "../manifest.js";
import { fail } from "./document.js";

export function lineage(
  input: SegmentInput,
  s: SegmentManifest,
  ordinal: number,
  ranges: PointRange[] = [{ start: 0, end: s.point_count }],
): SegmentLineage[] {
  return ranges.map((r) => ({
    ordinal,
    source_version_id: input.version_id,
    source_segment_id: s.segment_id,
    start: r.start,
    end_exclusive: r.end,
    evidence_kind: "exact",
    evidence: {},
  }));
}
export function validateInput(
  input: SegmentInput,
  manifest = readManifest(
    input.raw,
    (i) => input.segments[i]?.segment_id ?? "missing",
  ),
) {
  if (input.raw.length > MAX_KML_BYTES) fail("KML exceeds 128 MiB");
  if (
    manifest.status !== "ready" ||
    manifest.segments.length !== input.segments.length
  )
    fail(`KML is not editable: ${manifest.error ?? "manifest mismatch"}`);
  for (const [i, s] of manifest.segments.entries()) {
    const expected = input.segments[i]!;
    if (
      s.ordinal !== expected.ordinal ||
      s.geometry_kind !== expected.geometry_kind ||
      s.point_count !== expected.point_count ||
      s.time_status !== expected.time_status ||
      JSON.stringify(s.locator) !== JSON.stringify(expected.locator)
    )
      fail("Segment manifest does not match source XML");
  }
  validatePresentation(
    input.settings,
    input.segments.map((s) => s.segment_id),
  );
}
export function finish(
  raw: Uint8Array,
  ids: string[],
  kinds: SegmentManifest["source_kind"][],
  settings: SegmentInput["settings"],
  sources: SegmentLineage[],
  changes: SegmentEditResult["changes"],
): SegmentEditResult {
  if (raw.length > MAX_KML_BYTES) fail("Edited KML exceeds 128 MiB");
  const manifest = readManifest(raw, (i) => ids[i] ?? "missing");
  if (
    manifest.status !== "ready" ||
    manifest.segments.length !== ids.length ||
    new Set(ids).size !== ids.length
  )
    fail(
      `Invalid edited geometry: ${manifest.error ?? "segment identity mismatch"}`,
    );
  if (manifest.segments.reduce((n, s) => n + s.point_count, 0) > MAX_POINTS)
    fail("Edited KML exceeds point limit");
  manifest.segments.forEach((s, i) => {
    s.source_kind = kinds[i]!;
  });
  changes.after_edges = resolvedEdges(settings, ids);
  return {
    raw,
    segments: manifest.segments,
    settings: validatePresentation(settings, ids),
    sources,
    changes,
  };
}

export function initialChanges(
  input: SegmentInput,
): SegmentEditResult["changes"] {
  return {
    added_points: 0,
    removed_points: 0,
    removed_ranges: [],
    removed_gaps: [],
    before_edges: resolvedEdges(
      input.settings,
      input.segments.map((s) => s.segment_id),
    ),
    after_edges: [],
    warnings: [],
  };
}

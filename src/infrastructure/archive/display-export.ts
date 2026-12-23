import type Database from "better-sqlite3";
import { lightweightLine } from "../../shared/lightweight-kml.js";
import type { TrackReference } from "../../shared/track-reference.js";
import type { PlacemarkSamples } from "../xml/placemark-samples.js";
import {
  displayKml,
  type DisplayCapture,
  type DisplayView,
} from "../xml/display.js";
import { withDocument } from "../xml/document.js";
import { readTrackData } from "../xml/trackdata.js";
import { archiveId, currentEntry, versionDigest } from "./versions/queries.js";
import { rawObject, readTransaction } from "./database.js";
import { displayed, readPresentation, resolveTrack } from "./presentation.js";

function displayInput(
  db: Database.Database,
  entry: string,
  ref?: TrackReference,
) {
  const reference = resolveTrack(db, ref ?? { entry });
  const { segments, settings } = readPresentation(db, reference);
  return {
    version_id: reference.version_id!,
    raw: rawObject(db, reference.sha256),
    segments,
    settings,
  };
}

export function exportDisplay(
  db: Database.Database,
  entry: string,
  ref?: TrackReference,
  showTunnels = true,
  rdpToleranceMeters = 0,
  samples?: PlacemarkSamples,
  capture?: DisplayCapture,
) {
  return displayKml(
    displayInput(db, entry, ref),
    showTunnels,
    rdpToleranceMeters,
    samples,
    capture,
  );
}

export function lightweightLines(
  db: Database.Database,
  entry: string,
  keepAltitude: boolean,
  tolerance = 0,
) {
  const { raw, segments, settings } = displayInput(db, entry);
  const source = withDocument(raw, (doc) => readTrackData(doc));
  return viewLines(
    displayed(source, segments, settings).view,
    keepAltitude,
    tolerance,
  );
}

export function viewLines(
  view: DisplayView,
  keepAltitude = false,
  tolerance = 0,
) {
  const lines = view.segments.map(
    (segment) =>
      lightweightLine(
        segment.longitude,
        segment.latitude,
        tolerance,
        keepAltitude ? segment.altitude : null,
      ).xml,
  );
  for (const edge of view.connections) {
    const coordinates = edge.coordinates
      .map((point) => point.join(","))
      .join(" ");
    lines.push(
      `<LineString><coordinates>${coordinates}</coordinates></LineString>`,
    );
  }
  return lines.join("");
}

export function exportTrackVersion(
  file: string,
  entryId: string,
  options: { version?: string; presentation?: string; showTunnels: boolean },
) {
  return readTransaction(file, (db) => {
    const current = currentEntry(db, entryId);
    const version = options.version ?? current.version_id;
    const sha256 = versionDigest(db, entryId, version);
    // Historical exports default to the first presentation recorded for that version.
    const presentation =
      options.presentation ??
      (version === current.version_id
        ? current.presentation_id
        : (
            db
              .prepare(
                "SELECT id FROM track_presentations WHERE version_id=? ORDER BY rowid LIMIT 1",
              )
              .get(version) as { id: string }
          ).id);
    return exportDisplay(
      db,
      current.path,
      {
        entry: current.path,
        archive_id: archiveId(db),
        entry_id: entryId,
        version_id: version,
        presentation_id: presentation,
        sha256,
      },
      options.showTunnels,
    );
  });
}

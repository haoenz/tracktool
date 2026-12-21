import type Database from "better-sqlite3";
import type { TrackSegment } from "../../domain/trackdata.js";
import type { TrackReference } from "../../shared/track-reference.js";
import type { PlacemarkSamples } from "../xml/placemark-samples.js";
import {
  displayKml,
  type DisplayCapture,
  type DisplayView,
} from "../xml/display.js";
import { withDocument } from "../xml/document.js";
import { readTrackData } from "../xml/trackdata.js";
import { rawObject } from "./database.js";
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

function lightweightLine(segment: TrackSegment, keepAltitude: boolean) {
  const { longitude, latitude, altitude } = segment;
  const points: string[] = [];
  for (let i = 0; i < longitude.length; i++) {
    const height = keepAltitude ? altitude?.[i] : undefined;
    const xy = `${longitude[i]},${latitude[i]}`;
    const point = Number.isFinite(height) ? `${xy},${height}` : xy;
    if (point !== points.at(-1)) points.push(point);
  }
  // A stationary segment still needs two vertices to be a KML LineString.
  if (points.length === 1) points.push(points[0]!);
  return `<LineString><coordinates>${points.join(" ")}</coordinates></LineString>`;
}

export function lightweightLines(
  db: Database.Database,
  entry: string,
  keepAltitude: boolean,
) {
  const { raw, segments, settings } = displayInput(db, entry);
  const source = withDocument(raw, (doc) => readTrackData(doc));
  return viewLines(displayed(source, segments, settings).view, keepAltitude);
}

export function viewLines(view: DisplayView, keepAltitude = false) {
  const lines = view.segments.map((segment) =>
    lightweightLine(segment, keepAltitude),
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

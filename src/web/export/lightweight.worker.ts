import {
  collectionMarkup,
  lightweightLine,
} from "../../shared/lightweight-kml.js";
import {
  collectionTargets,
  type CollectionOptions,
} from "../../shared/collection-export.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { Position, SelectedTrack } from "../../shared/map.js";
import { detailGeometry } from "../../shared/overview-geometry.js";
import { readGeometry } from "../cache/local-geometry.js";

export interface LightJob {
  archiveId: string;
  rows: OverviewEntry[];
  options: CollectionOptions;
}
export interface LightResult {
  files: { name: string; blob: Blob }[];
  original: number;
  kept: number;
  preview: SelectedTrack[];
  partial: boolean;
}

// SQLite orders paths by UTF-8 bytes. JS's default UTF-16 order differs for
// supplementary characters, and the device's locale must not affect export.
function byPath(a: OverviewEntry, b: OverviewEntry) {
  const left = a.entry,
    right = b.entry;
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const diff = left.codePointAt(i)! - right.codePointAt(i)!;
    if (diff) return diff;
  }
  return left.length - right.length;
}

async function render({
  archiveId,
  rows,
  options,
}: LightJob): Promise<LightResult | null> {
  const tolerance = options.rdpToleranceMeters ?? 0;
  const files: LightResult["files"] = [];
  let original = 0,
    kept = 0;
  // Keep map updates bounded even if the export contains millions of points.
  const previewLimit = 30_000;
  let partial = false;
  const preview: SelectedTrack[] = [];
  let sample:
    { line: Position[]; row: OverviewEntry; removed: number } | undefined;
  rows.sort(byPath);
  for (const { category, name } of collectionTargets(options)) {
    const selected = rows.filter((r) => r.kind === category);
    if (options.omitEmptyCategories && !selected.length) continue;
    const { opening, end } = collectionMarkup(category);
    const parts: BlobPart[] = [opening];
    for (const row of selected) {
      const geometry = await readGeometry(
        archiveId,
        row,
        false,
        options.keepAltitude,
      );
      if (!geometry) return null;
      const segments: Position[][] = [],
        tunnels: number[] = [];
      const connections = new Set(geometry.tunnel_segments);
      let points = 0;
      const xml: string[] = [];
      for (const [i, line] of geometry.segments.entries()) {
        const tunnel = connections.has(i);
        const result = lightweightLine(
          Float64Array.from(line, (p) => p[0]),
          Float64Array.from(line, (p) => p[1]),
          tunnel ? 0 : tolerance,
          geometry.altitudes?.[i],
        );
        xml.push(result.xml);
        original += line.length;
        kept += result.indices.length;
        points += result.indices.length;
        if (!tolerance) continue;
        if (kept > previewLimit && !partial) {
          partial = true;
          preview.length = 0;
        }
        const removed = line.length - result.indices.length;
        if (!tunnel && (!sample || removed > sample.removed)) {
          sample = {
            line: result.indices
              .slice(0, previewLimit)
              .map((index) => line[index]!),
            row,
            removed,
          };
        }
        if (!partial) {
          if (tunnel) tunnels.push(segments.length);
          segments.push(result.indices.map((index) => line[index]!));
        }
      }
      parts.push(new TextEncoder().encode(xml.join("")));
      if (segments.length && !partial)
        preview.push({
          entry: row.entry,
          sha256: row.sha256,
          points,
          geojson: detailGeometry(row.id, {
            segments,
            tunnel_segments: tunnels,
          }),
        });
    }
    parts.push(end);
    files.push({
      name,
      blob: new Blob(parts, { type: "application/vnd.google-earth.kml+xml" }),
    });
  }
  if (partial && sample) {
    const { row, line } = sample;
    preview.push({
      entry: row.entry,
      sha256: row.sha256,
      points: line.length,
      geojson: detailGeometry(row.id, { segments: [line] }),
    });
  }
  return files.length ? { files, original, kept, preview, partial } : null;
}

self.onmessage = ({ data }: MessageEvent<LightJob>) => {
  void render(data)
    .then((result) => self.postMessage(result))
    .catch(() => self.postMessage(null));
};

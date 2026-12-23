import type { OverviewEntry } from "../../shared/overview.js";
import { sampleGeometry } from "../../shared/sample-geometry.js";
import { readSamples } from "./sample-store.js";

export async function readGeometry(
  archive: string,
  entry: OverviewEntry,
  touch = true,
  keepAltitude = false,
) {
  const samples = await readSamples(
    archive,
    entry.sha256,
    keepAltitude ? "altitude" : "coordinates",
    touch,
  );
  if (samples) return sampleGeometry(samples, entry, keepAltitude);
}

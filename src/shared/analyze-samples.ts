import { analyzeTrack } from "./analyze-track.js";
import { recordedKilometersPerHour } from "./recorded-speed.js";
import type { SampleSegment } from "./sample-codec.js";
import type { SpeedMode, SpeedViewport } from "./speed-chart.js";
import type { TrackData } from "./trackdata.js";

export function analyzeSamples(
  samples: SampleSegment[][],
  mode: SpeedMode,
  viewport?: SpeedViewport,
) {
  const data: TrackData = {
    name: "",
    source: "",
    track_tags: "",
    start_name: "",
    end_name: "",
    tracks: samples.map((track, i) => ({
      index: i + 1,
      placemark_id: "",
      name: "",
      segments: track.map((s) => ({
        kind: s.type === 1 ? "gx:Track" : "LineString",
        geometry_id: "",
        longitude: s.longitude,
        latitude: s.latitude,
        altitude: s.altitude,
        time_us: s.time,
        recorded_kmh:
          s.type === 1 && mode === "auto"
            ? recordedKilometersPerHour(
                s.fields.find((c) => c.field === "GxTrackExtendedData")?.rows,
              )
            : undefined,
      })),
    })),
  };
  return analyzeTrack(data, undefined, viewport);
}

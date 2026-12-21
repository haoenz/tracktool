export interface TrackSegment {
  kind: "LineString" | "gx:Track";
  geometry_id: string;
  longitude: Float64Array;
  latitude: Float64Array;
  altitude: Float64Array | null;
  time_us: BigInt64Array | null;
  /** Optional input for speed profiles and drift detection. Never used by movement statistics or the geometry index. */
  recorded_kmh?: Float64Array;
}
export interface TrackFeature {
  index: number;
  placemark_id: string;
  name: string;
  segments: TrackSegment[];
}
export interface TrackData {
  source: string;
  name: string;
  track_tags: string;
  start_name: string;
  end_name: string;
  tracks: TrackFeature[];
}

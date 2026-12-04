import type Database from "better-sqlite3";
import {
  ADMINISTRATIVE_RESOLVER_VERSION,
  administrativeLocation,
  reparseAdministrativeLocation,
} from "../../domain/administrative-location.js";
import { AppError, checkCancelled } from "../../domain/errors.js";
import { LruStore } from "../../domain/lru.js";
import { bindSegments } from "../../domain/presentation.js";
import type {
  Presentation,
  SegmentManifest,
} from "../../domain/track-version.js";
import type { TrackData } from "../../domain/trackdata.js";
import type { XmlPort } from "../../services/ports.js";
import type {
  AdministrativeLocation,
  EndpointLocation,
  GeocodeResponse,
} from "../../shared/endpoint-location.js";
import type { TrackReference } from "../../shared/track-reference.js";
import { withDocument } from "../xml/document.js";
import { readTrackData } from "../xml/trackdata.js";
import { rawObject, readTransaction, transaction } from "./database.js";
import { readPresentation, resolveTrack } from "./presentation.js";

type EndpointPoint = Pick<
  EndpointLocation,
  "endpoint" | "latitude" | "longitude"
>;
type EndpointSnapshot = Pick<
  TrackReference,
  "entry_id" | "presentation_id" | "sha256"
>;
const endpointPoints = new LruStore<string, EndpointPoint[]>(
  256,
  512,
  (points) => points.length,
);

function presentationEndpoints(
  data: TrackData,
  {
    segments,
    settings,
  }: { segments: SegmentManifest[]; settings: Presentation },
): EndpointPoint[] {
  const byId = new Map(
    bindSegments(data, segments).map((s) => [s.segment_id, s]),
  );
  const ignored = new Set(settings.ignored);
  const visible = settings.order
    .filter((id) => !ignored.has(id))
    .map((id) => byId.get(id)!)
    .filter((s) => s.longitude.length);
  const first = visible[0],
    last = visible.at(-1);
  if (!first || !last) return [];
  return [
    {
      endpoint: "start",
      latitude: first.latitude[0]!,
      longitude: first.longitude[0]!,
    },
    {
      endpoint: "end",
      latitude: last.latitude.at(-1)!,
      longitude: last.longitude.at(-1)!,
    },
  ];
}

function cachedLocation(
  db: Database.Database,
  point: Pick<EndpointPoint, "latitude" | "longitude">,
  language: string,
) {
  return db
    .prepare(
      `SELECT location_json,queried_at,resolver_version FROM track_endpoint_locations
    WHERE latitude=? AND longitude=? AND provider='google' AND language=? AND resolver_version=?
    ORDER BY queried_at DESC LIMIT 1`,
    )
    .get(
      point.latitude,
      point.longitude,
      language,
      ADMINISTRATIVE_RESOLVER_VERSION,
    ) as
    | { location_json: string; queried_at: string; resolver_version: number }
    | undefined;
}

export function endpointLocations(
  db: Database.Database,
  presentation: string,
  language = "zh-CN",
): EndpointLocation[] {
  const rows = db
    .prepare(
      `SELECT endpoint,latitude,longitude,provider,language,resolver_version,queried_at,location_json FROM track_endpoint_locations
    WHERE presentation_id=? AND provider='google' AND language=? AND resolver_version=? ORDER BY resolver_version DESC,endpoint DESC`,
    )
    .all(presentation, language, ADMINISTRATIVE_RESOLVER_VERSION) as (Omit<
    EndpointLocation,
    "location"
  > & { location_json: string })[];
  const seen = new Set<string>();
  return rows
    .filter((row) => {
      if (seen.has(row.endpoint)) return false;
      seen.add(row.endpoint);
      return true;
    })
    .sort((a, b) => b.endpoint.localeCompare(a.endpoint))
    .map(({ location_json, ...row }) => ({
      ...row,
      location: JSON.parse(location_json) as AdministrativeLocation,
    }));
}
export function displayedEndpointLocations(
  db: Database.Database,
  ref: EndpointSnapshot,
  presentation: () => { segments: SegmentManifest[]; settings: Presentation },
  language = "zh-CN",
): EndpointLocation[] {
  const locations = endpointLocations(db, ref.presentation_id, language);
  if (locations.length === 2) return locations;
  // Only decode geometry for entries that have already had locations resolved.
  if (
    !locations.length &&
    !db
      .prepare(
        `SELECT 1 FROM track_versions v JOIN track_presentations p ON p.version_id=v.id
    JOIN track_endpoint_locations l ON l.presentation_id=p.id
    WHERE v.entry_id=? AND l.provider='google' AND l.language=? AND l.resolver_version=? LIMIT 1`,
      )
      .get(ref.entry_id, language, ADMINISTRATIVE_RESOLVER_VERSION)
  )
    return locations;

  const key = `${ref.presentation_id}:${ref.sha256}`;
  let points = endpointPoints.get(key);
  if (!points) {
    try {
      const metadata = presentation();
      points = withDocument(rawObject(db, ref.sha256), (doc) =>
        presentationEndpoints(readTrackData(doc), metadata),
      );
      endpointPoints.set(key, points);
    } catch (error) {
      // Unreadable geometry should still allow access to the track metadata.
      if (!(error instanceof AppError) || error.code !== "USER_INPUT")
        throw error;
      return locations;
    }
  }
  for (const point of points) {
    if (locations.some((location) => location.endpoint === point.endpoint))
      continue;
    const stored = cachedLocation(db, point, language);
    if (stored) {
      const { location_json, ...metadata } = stored;
      locations.push({
        ...point,
        ...metadata,
        provider: "google",
        language,
        location: JSON.parse(location_json) as AdministrativeLocation,
      });
    }
  }
  return locations.sort((a, b) => b.endpoint.localeCompare(a.endpoint));
}

export function currentEndpointLocations(
  file: string,
  entry: string,
  language = "zh-CN",
) {
  return readTransaction(file, (db) => {
    const row = db
      .prepare("SELECT path FROM archive_entries WHERE id=? AND state='active'")
      .get(entry) as { path: string } | undefined;
    if (!row) throw new AppError("USER_INPUT", "活动轨迹不存在");
    const ref = resolveTrack(db, { entry: row.path });
    return {
      ...ref,
      endpoints: displayedEndpointLocations(
        db,
        ref,
        () => readPresentation(db, ref),
        language,
      ),
    };
  });
}
export type EndpointGeocoder = {
  getAdministrative(
    point: [number, number],
    key: string,
    language: string,
    signal: AbortSignal,
  ): Promise<AdministrativeLocation>;
};
export type EndpointEvidence = {
  latitude: number;
  longitude: number;
  language: string;
  queriedAt: string;
  response: GeocodeResponse;
};
export type FillEndpointOptions = {
  entry?: string;
  entries?: string[];
  limit?: number;
  language?: string;
  dryRun?: boolean;
  refresh?: boolean;
  retryIncomplete?: boolean;
  offline?: boolean;
  evidence?: EndpointEvidence[];
  onProgress?: (value: Record<string, unknown>) => void;
};
export async function fillEndpointLocations(
  file: string,
  xml: XmlPort,
  geocoder: EndpointGeocoder,
  key: string,
  inputSignal: AbortSignal,
  options: FillEndpointOptions = {},
) {
  const controller = new AbortController();
  const signal = AbortSignal.any([inputSignal, controller.signal]);
  const language = options.language ?? "zh-CN";
  const evidence = new Map(
    (options.evidence ?? [])
      .filter((v) => v.language === language)
      .map((v) => [JSON.stringify([v.latitude, v.longitude]), v]),
  );
  if (
    options.limit !== undefined &&
    (!Number.isInteger(options.limit) || options.limit < 1)
  )
    throw new AppError("USER_INPUT", "limit 必须为正整数");
  const summary = {
    tracks: 0,
    skipped: 0,
    queries: 0,
    reused: 0,
    saved: 0,
    incomplete: 0,
    failed: 0,
    planned: 0,
    reparsed: 0,
    pending: 0,
    fallback: 0,
    conflicts: 0,
  };
  const selected = options.entries ? [...new Set(options.entries)] : undefined;
  if (selected && !selected.length) return summary;
  const filters: string[] = [];
  const params: string[] = [];
  if (options.entry) {
    filters.push("AND id=?");
    params.push(options.entry);
  }
  if (selected) {
    filters.push(`AND id IN (${selected.map(() => "?").join(",")})`);
    params.push(...selected);
  }
  const entries = readTransaction(file, (db) => {
    return db
      .prepare(
        `SELECT id,path FROM archive_entries WHERE state='active' ${filters.join(" ")} ORDER BY path`,
      )
      .all(...params) as {
      id: string;
      path: string;
    }[];
  });
  if (options.entry && !entries.length)
    throw new AppError("USER_INPUT", "活动轨迹不存在");
  const reusable = (v: EndpointLocation) =>
    v.resolver_version === ADMINISTRATIVE_RESOLVER_VERSION &&
    !options.refresh &&
    (!options.retryIncomplete || v.location.status === "complete");
  const plannedCoordinates = new Set<string>();
  const pending = new Map<
    string,
    Promise<{ location: AdministrativeLocation; queriedAt: string }>
  >();
  async function processEntry(entry: { id: string; path: string }) {
    checkCancelled(signal);
    let ref: TrackReference;
    let counted = false;
    try {
      const input = readTransaction(file, (db) => {
        const resolved = resolveTrack(db, { entry: entry.path });
        if (resolved.entry_id !== entry.id)
          throw new AppError("USER_INPUT", "轨迹已变化，请重试");
        const existing = endpointLocations(
          db,
          resolved.presentation_id!,
          language,
        );
        if (existing.length === 2 && existing.every(reusable))
          return { resolved, existing, skip: true };
        if (existing.length === 2)
          return {
            resolved,
            existing,
            endpoints: existing.map((v) => ({
              endpoint: v.endpoint,
              latitude: v.latitude,
              longitude: v.longitude,
            })),
          };
        return {
          resolved,
          existing,
          raw: rawObject(db, resolved.sha256),
          presentation: readPresentation(db, resolved),
        };
      });
      ref = input.resolved;
      if (input.skip) {
        summary.skipped++;
        return;
      }
      summary.tracks++;
      counted = true;
      let endpoints = input.endpoints;
      if (!endpoints) {
        const result = await xml.run(
          input.raw!,
          { kind: "tracks", source: entry.path },
          signal,
        );
        if (!result.tracks) throw new AppError("TOOL", "轨迹解析没有返回坐标");
        endpoints = presentationEndpoints(result.tracks, input.presentation!);
        if (!endpoints.length)
          throw new AppError("USER_INPUT", "当前展示没有有效轨迹点");
      }
      for (const endpoint of endpoints) {
        checkCancelled(signal);
        if (
          ![endpoint.latitude, endpoint.longitude].every(Number.isFinite) ||
          Math.abs(endpoint.latitude) > 90 ||
          Math.abs(endpoint.longitude) > 180
        )
          throw new AppError("USER_INPUT", "端点坐标无效");
        if (
          input.existing.some(
            (v) =>
              v.endpoint === endpoint.endpoint &&
              v.latitude === endpoint.latitude &&
              v.longitude === endpoint.longitude &&
              reusable(v),
          )
        )
          continue;
        const coordinateKey = JSON.stringify([
          endpoint.latitude,
          endpoint.longitude,
        ]);
        const supplied = !options.refresh
          ? evidence.get(coordinateKey)
          : undefined;
        const stored = supplied
          ? {
              location_json: JSON.stringify(
                administrativeLocation(
                  supplied.response.results,
                  supplied.response.status === "ZERO_RESULTS",
                  { rawResponse: supplied.response },
                ),
              ),
              queried_at: supplied.queriedAt,
              resolver_version: ADMINISTRATIVE_RESOLVER_VERSION,
            }
          : (!options.refresh || options.offline) &&
            readTransaction(file, (db) =>
              cachedLocation(db, endpoint, language),
            );
        const oldLocation = stored
          ? (JSON.parse(stored.location_json) as AdministrativeLocation)
          : undefined;
        const normalized =
          oldLocation && stored
            ? !options.refresh
              ? oldLocation
              : reparseAdministrativeLocation(oldLocation)
            : undefined;
        const cached =
          stored &&
          normalized &&
          (options.offline ||
            supplied ||
            normalized.status === "complete" ||
            !options.retryIncomplete)
            ? { ...stored, location: normalized }
            : undefined;
        if (options.dryRun) {
          summary.planned++;
          const reuse = !!cached || plannedCoordinates.has(coordinateKey);
          if (!reuse && !options.offline) summary.queries++;
          plannedCoordinates.add(coordinateKey);
          options.onProgress?.({
            entry_id: entry.id,
            path: entry.path,
            ...endpoint,
            action:
              cached && options.refresh
                ? "reparse"
                : reuse
                  ? "reuse"
                  : options.offline
                    ? "missing_evidence"
                    : "query",
            dry_run: true,
          });
          continue;
        }
        if (!cached && options.offline) {
          summary.pending++;
          options.onProgress?.({
            entry_id: entry.id,
            path: entry.path,
            ...endpoint,
            action: "missing_evidence",
          });
          continue;
        }
        let location: AdministrativeLocation, queriedAt: string;
        let reused = !!cached;
        if (cached) {
          location = cached.location;
          if (options.refresh) summary.reparsed++;
          queriedAt = cached.queried_at;
          summary.reused++;
        } else {
          if (!key) throw new AppError("USER_INPUT", "未配置 Google API 密钥");
          let lookup = pending.get(coordinateKey);
          if (!lookup) {
            summary.queries++;
            lookup = geocoder
              .getAdministrative(
                [endpoint.latitude, endpoint.longitude],
                key,
                language,
                signal,
              )
              .then((location) => ({
                location,
                queriedAt: new Date().toISOString(),
              }));
            pending.set(coordinateKey, lookup);
          } else {
            summary.reused++;
            reused = true;
          }
          try {
            ({ location, queriedAt } = await lookup);
          } catch (error) {
            pending.delete(coordinateKey);
            throw error;
          }
        }
        checkCancelled(signal);
        transaction(file, true, (db) => {
          const current = resolveTrack(db, { entry: entry.path });
          if (
            current.entry_id !== ref.entry_id ||
            current.version_id !== ref.version_id ||
            current.presentation_id !== ref.presentation_id
          )
            throw new AppError("USER_INPUT", "查询期间轨迹发生变化，请重试");
          db.prepare(
            `INSERT INTO track_endpoint_locations(presentation_id,endpoint,latitude,longitude,provider,language,resolver_version,status,location_json,queried_at)
          VALUES (?,?,?,?,'google',?,?,?,?,?) ON CONFLICT(presentation_id,endpoint,provider,language,resolver_version) DO UPDATE SET latitude=excluded.latitude,longitude=excluded.longitude,status=excluded.status,location_json=excluded.location_json,queried_at=excluded.queried_at`,
          ).run(
            ref.presentation_id!,
            endpoint.endpoint,
            endpoint.latitude,
            endpoint.longitude,
            language,
            ADMINISTRATIVE_RESOLVER_VERSION,
            location.status,
            JSON.stringify(location),
            queriedAt,
          );
        });
        summary.saved++;
        if (location.status !== "complete") summary.incomplete++;
        if (location.resolution?.mode === "fallback") summary.fallback++;
        if (location.resolution?.conflict_fields.length) summary.conflicts++;
        options.onProgress?.({
          entry_id: entry.id,
          path: entry.path,
          ...endpoint,
          location,
          reused,
        });
      }
    } catch (error) {
      checkCancelled(signal);
      summary.failed++;
      if (!counted) summary.tracks++;
      const message =
        error instanceof AppError ? error.message : "端点行政区处理失败";
      options.onProgress?.({
        entry_id: entry.id,
        path: entry.path,
        error: message,
      });
      // Credential/quota errors affect every following entry; preserve completed endpoints and stop.
      if (
        /Google API key|REQUEST_DENIED|OVER_QUERY_LIMIT|INVALID_REQUEST/.test(
          message,
        )
      )
        throw new AppError("TOOL", message);
    }
  }
  let cursor = 0;
  let fatal: unknown;
  async function worker() {
    try {
      while (cursor < entries.length && !signal.aborted) {
        if (options.limit && summary.tracks >= options.limit) break;
        await processEntry(entries[cursor++]!);
      }
      checkCancelled(signal);
    } catch (error) {
      fatal ??= error;
      controller.abort();
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(4, entries.length) }, () => worker()),
  );
  if (fatal) throw fatal;
  checkCancelled(inputSignal);
  return summary;
}

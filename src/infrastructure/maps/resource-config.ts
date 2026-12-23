import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { directOrigins } from "../../shared/tile-url.js";
import type { MapConfig, MapPreset } from "../../shared/map.js";
import { rasterReprojectionVersion } from "./raster-reprojection.js";
import { vectorLabelVersion } from "./vector-labels.js";

export type Preset = MapPreset & {
  url: string;
  invalid_tile_sha256?: string[];
};
export type Vector = {
  tiles: string[];
  vector_layers: { id: string; fields?: Record<string, string> }[];
  maxzoom?: number;
};
export type Assets = {
  maplibre: string;
  gcoord: string;
  font: string;
  files: Record<string, { sha256: string }>;
  renderer_sha256: string;
};
export const hash = (value: Uint8Array | string) =>
  createHash("sha256").update(value).digest("hex");
const credit = "OpenFreeMap © OpenMapTiles © OpenStreetMap contributors";

type Environment = Record<string, string | undefined>;
export function resourceLimits(env: Environment, cacheMiB?: number) {
  if (env.TRACKTOOL_MAP_TILEJSON && !env.TRACKTOOL_MAP_VECTOR_ATTRIBUTION)
    throw new AppError(
      "USER_INPUT",
      "自定义矢量源需配置 TRACKTOOL_MAP_VECTOR_ATTRIBUTION 以保留实际来源署名",
    );
  const setting = (name: string, value: number, low: number, high: number) => {
    const n = Number(env[name] ?? value);
    if (!Number.isInteger(n) || n < low || n > high)
      throw new AppError("USER_INPUT", `${name} 需为 ${low}–${high} 的整数`);
    return n;
  };
  const workers = setting("TRACKTOOL_MAP_DOWNLOADS", 8, 1, 32),
    capacity =
      (cacheMiB ?? setting("TRACKTOOL_MAP_CACHE_MIB", 1024, 0, 4096)) *
      1024 *
      1024;
  const limits: Record<string, number> = {
    google: 8,
    bing: 4,
    vector: 6,
    openrailwaymap: 2,
    openseamap: 2,
    openinframap: 2,
  };
  try {
    const configured: unknown = JSON.parse(
      env.TRACKTOOL_MAP_PROVIDER_LIMITS ?? "{}",
    );
    if (
      !configured ||
      typeof configured !== "object" ||
      Array.isArray(configured)
    )
      throw new Error();
    for (const [k, v] of Object.entries(configured)) {
      if (
        !Object.hasOwn(limits, k) ||
        typeof v !== "number" ||
        !Number.isInteger(v) ||
        v < 1 ||
        v > 32
      )
        throw new Error();
      limits[k] = v;
    }
  } catch {
    throw new AppError(
      "USER_INPUT",
      "TRACKTOOL_MAP_PROVIDER_LIMITS 需为已知提供方到 1–32 整数的 JSON",
    );
  }

  return { workers, limits, capacity };
}

export function resourceVersions(
  root: string,
  assets: Assets,
  resourceVersion: string,
  vector: Vector | undefined,
  env: Environment,
): Record<string, unknown> {
  const templates = vector?.tiles ?? [];
  return {
    map_resources: resourceVersion,
    renderer: "tracktool-map-ts-v1",
    raster_reprojection: rasterReprojectionVersion,
    vector_labels: vectorLabelVersion,
    renderer_sha256: assets.renderer_sha256,
    playwright: "1.61.0",
    maplibre: assets.maplibre,
    gcoord: assets.gcoord,
    basemap_presets_sha256: hash(
      readFileSync(path.join(root, "data/basemaps.json")),
    ),
    font: assets.font,
    font_sha256:
      assets.files["static/vendor/NotoSansCJKsc-Regular.otf"]!.sha256,
    basemap: {
      templates: templates.map((u) => {
        const p = new URL(u);
        return p.host === "tiles.openfreemap.org" && !p.search && !p.hash
          ? u
          : "custom";
      }),
      sha256: hash(JSON.stringify(templates)),
    },
    vector_attribution: env.TRACKTOOL_MAP_VECTOR_ATTRIBUTION ?? credit,
  };
}

export function publicMapConfig(
  sources: Record<string, Preset>,
  direct: boolean,
  vector: Vector | undefined,
  env: Environment,
  versions: Record<string, unknown>,
): MapConfig {
  const presets = Object.values(sources).map((s) => {
    const keys = [
      "id",
      "name",
      "group",
      "tile_size",
      "tile_display_size",
      "maxzoom",
      "crs",
      "imagery",
      "attribution",
      "kind",
      "format",
      "content",
      "minzoom",
    ] as const;
    return {
      ...Object.fromEntries(keys.map((k) => [k, s[k]])),
      ...(direct &&
      s.format !== "vector" &&
      directOrigins.includes(new URL(s.url).origin)
        ? { direct: { url: s.url, invalid: s.invalid_tile_sha256 } }
        : {}),
      available: true,
      category: s.category ?? "base",
    } as MapPreset;
  });
  return {
    versions,
    vectorMaxZoom: Math.min(14, vector?.maxzoom ?? 14),
    basemaps: presets.filter((s) => s.kind === "basemap"),
    overlays: presets.filter((s) => s.kind === "overlay"),
    vectorLayers: Object.fromEntries(
      (vector?.vector_layers ?? []).map((l) => [l.id, l.fields ?? {}]),
    ),
    attribution: credit,
    customVectorAttribution: env.TRACKTOOL_MAP_VECTOR_ATTRIBUTION ?? "",
  };
}

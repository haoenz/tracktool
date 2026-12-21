import { CACHE_LIMIT_MIB } from "../shared/cache-capacity.js";
import {
  DEFAULT_EXPORT_CACHE_MIB,
  ExportCacheCapacitySchema,
} from "../shared/collection-export.js";
import { TileCacheCapacitySchema } from "../shared/tile-cache.js";
import type { PublicConfig } from "../shared/contracts.js";
import {
  CategorySchema,
  LogLevelSchema,
  PublicConfigSchema,
} from "../shared/contracts.js";
import { AppError } from "./errors.js";

export type ConfigData = Record<string, unknown>;
export const DEFAULTS: ConfigData = {
  log_level: "INFO",
  map_cache_mib: 1024,
  export_cache_enabled: true,
  export_cache_mib: DEFAULT_EXPORT_CACHE_MIB,
  archive_path: "",
  auto_fill_locations: true,
  google_api_key: "",
  "track_tag.Default": [
    "默认",
    "徒步",
    "爬山",
    "骑行",
    "驾车",
    "摩托",
    "轮船",
    "散步",
    "跑步",
  ],
  "track_tag.Train": ["轨交", "缆车", "地铁", "火车"],
  "track_tag.Flight": ["飞机", "滑翔"],
};
export const categories = CategorySchema.options;
export function parseBool(value: unknown): boolean | undefined {
  const text = String(value).trim().toLowerCase();
  if (["true", "on", "yes", "1"].includes(text)) return true;
  if (["false", "off", "no", "0"].includes(text)) return false;
  return undefined;
}
// Existing settings can exceed the new budget. Keep the tile allocation
// (including any environment override) first, then use the remaining space.
export function cacheCapacities(config: ConfigData, tileOverride?: string) {
  const bounded = (value: unknown, fallback: number) => {
    const n = Number(value);
    return Number.isInteger(n) && n >= 0
      ? Math.min(n, CACHE_LIMIT_MIB)
      : fallback;
  };
  const map_cache_mib = bounded(tileOverride ?? config.map_cache_mib, 1024);
  const export_cache_mib = Math.min(
    bounded(config.export_cache_mib, DEFAULT_EXPORT_CACHE_MIB),
    CACHE_LIMIT_MIB - map_cache_mib,
  );
  return { map_cache_mib, export_cache_mib };
}

export function checkCacheCapacity(
  config: ConfigData,
  key: "map_cache_mib" | "export_cache_mib",
  value: number,
  tileOverride?: string,
) {
  const current = cacheCapacities(config, tileOverride);
  const other =
    key === "map_cache_mib" ? current.export_cache_mib : current.map_cache_mib;
  if (value + other > CACHE_LIMIT_MIB)
    throw new AppError(
      "USER_INPUT",
      `两项缓存合计不能超过 ${CACHE_LIMIT_MIB} MiB，当前此项最多可设为 ${CACHE_LIMIT_MIB - other} MiB`,
    );
}

export function exportCacheSettings(config: ConfigData, tileOverride?: string) {
  const capacityMiB = cacheCapacities(config, tileOverride).export_cache_mib;
  return {
    enabled:
      capacityMiB > 0 && (parseBool(config.export_cache_enabled) ?? true),
    capacityMiB,
  };
}
export function parseTagSpec(spec: string): { sign: string; names: string[] } {
  const sign = /^[+-]/.test(spec) ? spec[0]! : "";
  const body = spec.slice(sign.length);
  if (!body.trim()) {
    if (sign) throw new AppError("USER_INPUT", `${sign} 后缺少活动名称`);
    return { sign, names: [] };
  }
  const names = body.split(",").map((s) => s.trim());
  if (names.some((n) => !n))
    throw new AppError("USER_INPUT", "活动名称为空（多个名称用逗号分隔）");
  return { sign, names: [...new Set(names)] };
}
export function tagMap(data: ConfigData): ReadonlyMap<string, string> {
  const result = new Map<string, string>();
  for (const [key, values] of Object.entries(data)) {
    if (!key.startsWith("track_tag.")) continue;
    const category = key.slice("track_tag.".length);
    if (!CategorySchema.safeParse(category).success)
      throw new AppError("USER_INPUT", `配置中存在未知的轨迹分类：${key}`);
    if (!Array.isArray(values))
      throw new AppError("USER_INPUT", `${key} 必须是活动名称列表`);
    for (const activity of values) {
      const name = String(activity).trim();
      if (!name) throw new AppError("USER_INPUT", `${key} 中存在空的活动名称`);
      const owner = result.get(name);
      if (owner !== undefined && owner !== category)
        throw new AppError(
          "USER_INPUT",
          `活动“${name}”同时出现在 ${owner} 和 ${category} 中`,
        );
      result.set(name, category);
    }
  }
  return result;
}
export function changeTagList(
  data: ConfigData,
  key: string,
  spec: string,
): ConfigData {
  if (
    !key.startsWith("track_tag.") ||
    !CategorySchema.safeParse(key.slice(10)).success
  )
    throw new AppError("USER_INPUT", `未知的轨迹分类：${key}`);
  const result = structuredClone(data);
  const { sign, names } = parseTagSpec(spec);
  const current = Array.isArray(data[key]) ? data[key].map(String) : [];
  result[key] =
    sign === "+"
      ? [...new Set([...current, ...names])]
      : sign === "-"
        ? current.filter((v) => !names.includes(v))
        : names;
  if (sign !== "-")
    for (const category of categories) {
      const other = `track_tag.${category}`;
      if (other !== key && Array.isArray(result[other]))
        result[other] = result[other].filter((v) => !names.includes(String(v)));
    }
  return result;
}
export function normalizeScalar(key: string, value: string): unknown {
  if (!Object.hasOwn(DEFAULTS, key))
    throw new AppError("USER_INPUT", `未知的配置项：${key}`);
  if (key === "export_cache_mib") {
    const parsed = ExportCacheCapacitySchema.safeParse(
      value.trim() ? Number(value) : NaN,
    );
    if (!parsed.success)
      throw new AppError("USER_INPUT", "导出缓存容量需为 0–4096 MiB 的整数");
    return parsed.data;
  }
  if (key === "map_cache_mib") {
    const parsed = TileCacheCapacitySchema.safeParse(
      value.trim() ? Number(value) : NaN,
    );
    if (!parsed.success)
      throw new AppError("USER_INPUT", "瓦片缓存容量需为 0–4096 MiB 的整数");
    return parsed.data;
  }
  if (key === "log_level") {
    const parsed = LogLevelSchema.safeParse(value.toUpperCase());
    if (!parsed.success)
      throw new AppError("USER_INPUT", `未知的日志级别：${value}`);
    return parsed.data;
  }
  if (key === "auto_fill_locations" || key === "export_cache_enabled") {
    const parsed = parseBool(value);
    if (parsed === undefined)
      throw new AppError("USER_INPUT", `${key} 必须是 true 或 false`);
    return parsed;
  }
  if (key.startsWith("track_tag.")) parseTagSpec(value);
  return value;
}
export function resolveApiKey(
  data: ConfigData,
  envValue?: string,
  override?: string,
): string {
  return (envValue || override || String(data.google_api_key || "")).trim();
}
export function publicConfig(data: ConfigData, envKey?: string): PublicConfig {
  tagMap(data);
  const level = LogLevelSchema.safeParse(String(data.log_level).toUpperCase());
  return PublicConfigSchema.parse({
    log_level: level.success ? level.data : "INFO",
    archive_path: String(data.archive_path || ""),
    google_api_key_configured: Boolean(resolveApiKey(data, envKey)),
    "track_tag.Default": (data["track_tag.Default"] as unknown[]).map((v) =>
      String(v).trim(),
    ),
    "track_tag.Train": (data["track_tag.Train"] as unknown[]).map((v) =>
      String(v).trim(),
    ),
    "track_tag.Flight": (data["track_tag.Flight"] as unknown[]).map((v) =>
      String(v).trim(),
    ),
  });
}

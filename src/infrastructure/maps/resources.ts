import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import opentype from "opentype.js";
import { AppError, checkCancelled } from "../../domain/errors.js";
import { tileUrl } from "../../shared/tile-url.js";
import { MAP_LABEL_FONTS } from "../../shared/map-label.js";
import type { MapConfig } from "../../shared/map.js";
import { Downloads } from "./downloads.js";
import {
  rasterReprojectionVersion,
  RasterWorkers,
} from "./raster-reprojection.js";
import { TileCache } from "./tile-cache.js";
import { Transport } from "./transport.js";
import { labelVectorTile, vectorLabelVersion } from "./vector-labels.js";
import {
  type Assets,
  type Vector,
  type Preset,
  hash,
  resourceVersions,
  publicMapConfig,
  resourceLimits,
} from "./resource-config.js";
import { prepareVector } from "./vector-source.js";
import { checkTile, validateTile } from "./tile-validation.js";

export { tileUrl };
export class MapResources {
  readonly root: string;
  readonly presets: Record<string, Preset>;
  readonly assets: Assets;
  readonly tiles: TileCache;
  readonly downloads: Downloads;
  // Separate queues avoid holding download slots while waiting for source tiles.
  private readonly reprojections = new Downloads(2, { custom: 2 });
  private readonly raster = new RasterWorkers();
  private vector?: Vector;
  private httpVersion = "";
  get resourceVersion() {
    return this.httpVersion;
  }
  private preparing?: Promise<void>;
  private font?: opentype.Font;
  private readonly direct: boolean;
  private env: Record<string, string | undefined>;
  private fetcher: (url: string) => Promise<Buffer>;
  constructor(
    readonly cache: string,
    options: {
      cacheMiB?: number;
      root?: string;
      env?: Record<string, string | undefined>;
      fetch?: (url: string) => Promise<Buffer>;
    } = {},
  ) {
    this.direct = !options.root && !options.fetch;
    this.root =
      options.root ?? fileURLToPath(new URL("../../../maps/", import.meta.url));
    this.env = options.env ?? process.env;
    this.presets = Object.fromEntries(
      (
        JSON.parse(
          readFileSync(path.join(this.root, "data/basemaps.json"), "utf8"),
        ) as { sources: Preset[] }
      ).sources.map((p) => [p.id, p]),
    );
    this.assets = JSON.parse(
      readFileSync(path.join(this.root, "data/assets.json"), "utf8"),
    ) as Assets;

    const { capacity, workers, limits } = resourceLimits(
      this.env,
      options.cacheMiB,
    );
    this.tiles = new TileCache(cache, capacity);
    this.downloads = new Downloads(workers, limits);
    const transport = new Transport();
    this.fetcher = options.fetch ?? ((url) => transport.fetch(url));
  }
  async prepare(refresh = false): Promise<void> {
    if (this.vector && !refresh) return;
    if (this.preparing) return this.preparing;
    this.preparing = this.prepareOnce(refresh).finally(() => {
      this.preparing = undefined;
    });
    return this.preparing;
  }
  private async prepareOnce(refresh: boolean) {
    const { vector, httpVersion } = await prepareVector(
      this,
      this.env.TRACKTOOL_MAP_TILEJSON ?? "https://tiles.openfreemap.org/planet",
      this.fetcher,
      refresh,
    );
    this.vector = vector;
    this.httpVersion = httpVersion;
  }
  versions(): Record<string, unknown> {
    return resourceVersions(
      this.root,
      this.assets,
      this.resourceVersion,
      this.vector,
      this.env,
    );
  }
  checkText(text: string) {
    if (!this.font) {
      const bytes = readFileSync(
        path.join(this.root, "static/vendor/NotoSansCJKsc-Regular.otf"),
      );
      this.font = opentype.parse(
        bytes.buffer.slice(
          bytes.byteOffset,
          bytes.byteOffset + bytes.byteLength,
        ),
      );
    }
    const missing = [
      ...new Set(
        [...text].filter(
          (c) => !/^\s$/.test(c) && !this.font!.charToGlyphIndex(c),
        ),
      ),
    ].sort();
    if (missing.length)
      throw new AppError(
        "USER_INPUT",
        `固定字体缺少字符：${missing.slice(0, 20).join("")}；请修改标题，不能用缺字方框导出`,
      );
  }
  publicConfig(): MapConfig {
    return publicMapConfig(
      this.presets,
      this.direct,
      this.vector,
      this.env,
      this.versions(),
    );
  }
  async glyph(
    span: string,
    signal?: AbortSignal,
    exporting = false,
    font: string = MAP_LABEL_FONTS[0],
  ): Promise<Buffer> {
    if (!MAP_LABEL_FONTS.some((allowed) => allowed === font))
      throw new AppError("USER_INPUT", "无效地图字体");
    const m = /^(\d+)-(\d+)$/.exec(span),
      start = Number(m?.[1]),
      end = Number(m?.[2]);
    if (!m || start % 256 || end !== start + 255 || start < 0 || start > 65280)
      throw new AppError("USER_INPUT", "无效字体范围");
    const url = `https://tiles.openfreemap.org/fonts/${encodeURIComponent(font)}/${span}.pbf`,
      key = hash(`glyph-v1:${url}`);
    return this.downloads.load(
      key,
      "vector",
      async () => {
        const cached = this.tiles.get(key);
        if (cached) return cached;
        const data = await this.fetcher(url);
        if (data[0] !== 10)
          throw new AppError("USER_INPUT", "地图字体返回无效数据");
        this.tiles.put(key, data);
        return data;
      },
      signal,
      exporting,
    );
  }
  /** Browsing and PNG export share label normalization and raster reprojection. */
  async displayTile(
    source: string,
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
    exporting = false,
    crs: "wgs84" | "gcj02" = "wgs84",
  ): Promise<{ data: Buffer; mime: string }> {
    checkCancelled(signal);
    const preset = this.presets[source];
    checkTile(preset, source, z, x, y);
    if (crs === "gcj02") {
      if (preset?.crs !== "gcj02" || preset.format === "vector")
        throw new AppError("USER_INPUT", "GCJ-02 画布不支持该图层");
      return this.tile(source, z, x, y, signal, exporting);
    }
    if (source === "vector") {
      const original = await this.tile(source, z, x, y, signal, exporting);
      checkCancelled(signal);
      // Keep upstream tiles intact; rule changes only invalidate derived tiles.
      const key = hash(
        JSON.stringify([vectorLabelVersion, hash(original.data)]),
      );
      const cached = this.tiles.get(key);
      if (cached !== undefined) {
        try {
          await this.validate(source, cached, false);
          return { ...original, data: cached };
        } catch {
          this.tiles.delete(key);
        }
      }
      const data = labelVectorTile(original.data);
      this.tiles.put(key, data);
      return { ...original, data };
    }
    if (preset?.crs !== "gcj02" || preset.format === "vector")
      return this.tile(source, z, x, y, signal, exporting);
    const key = hash(
      JSON.stringify([rasterReprojectionVersion, preset, z, x, y]),
    );
    const data = await this.reprojections.load(
      key,
      "custom",
      async () => {
        const hit = this.tiles.get(key);
        if (hit !== undefined) {
          try {
            await this.validate(source, hit, false);
            return hit;
          } catch {
            this.tiles.delete(key);
          }
        }
        const result = await this.raster.render(
          z,
          x,
          y,
          preset.tile_size,
          async (tx, ty) =>
            (await this.tile(source, z, tx, ty, undefined, exporting)).data,
        );
        this.tiles.put(key, result);
        return result;
      },
      signal,
      exporting,
    );
    return { data, mime: "image/png" };
  }
  async tile(
    source: string,
    z: number,
    x: number,
    y: number,
    signal?: AbortSignal,
    exporting = false,
  ): Promise<{ data: Buffer; mime: string }> {
    checkCancelled(signal);
    const preset = this.presets[source];
    checkTile(preset, source, z, x, y);
    const template = source === "vector" ? this.vector?.tiles[0] : undefined;
    const url = preset
      ? tileUrl(preset, z, x, y)
      : template
          ?.replace("{z}", String(z))
          .replace("{x}", String(x))
          .replace("{y}", String(y));
    if (!url) throw new AppError("USER_INPUT", "地图源尚未配置");
    const key = hash(
      JSON.stringify([
        "tile-v2",
        source,
        url,
        preset?.tile_size ?? 256,
        preset ?? (source === "vector" ? this.vector : ""),
      ]),
    );
    const cached = async () => {
      const data = this.tiles.get(key);
      if (data !== undefined) {
        try {
          await this.validate(source, data, false);
          return data;
        } catch {
          this.tiles.delete(key);
        }
      }
      return undefined;
    };
    const hit = await cached();
    const data =
      hit ??
      (await this.downloads.load(
        key,
        preset ? source.split("-")[0]! : "vector",
        async () => {
          const hit = await cached();
          if (hit !== undefined) return hit;
          const data = await this.fetcher(url);
          await this.validate(source, data);
          this.tiles.put(key, data);
          return data;
        },
        signal,
        exporting,
      ));
    return {
      data,
      mime:
        source === "vector" || preset?.format === "vector"
          ? "application/x-protobuf"
          : data[0] === 255
            ? "image/jpeg"
            : data.toString("ascii", 0, 4) === "RIFF"
              ? "image/webp"
              : "image/png",
    };
  }
  async validate(
    source: string,
    data: Buffer,
    decodeRaster = true,
  ): Promise<void> {
    return validateTile(this.presets[source], source, data, decodeRaster);
  }
  async close() {
    await this.reprojections.close();
    await this.raster.close();
    await this.downloads.close();
    this.tiles.close();
  }
}

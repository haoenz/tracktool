import sharp from "sharp";
import { AppError } from "../../domain/errors.js";
import { type Preset, hash } from "./resource-config.js";

export function checkTile(
  preset: Preset | undefined,
  source: string,
  z: number,
  x: number,
  y: number,
) {
  if (
    (source !== "vector" && !preset) ||
    ![z, x, y].every(Number.isInteger) ||
    z < 0 ||
    z > 18 ||
    x < 0 ||
    y < 0 ||
    x >= 2 ** z ||
    y >= 2 ** z
  )
    throw new AppError("USER_INPUT", "无效瓦片坐标");
  if (preset && (z < preset.minzoom || z > preset.maxzoom))
    throw new AppError("USER_INPUT", "地图源不支持该瓦片级别");
}

export async function validateTile(
  preset: Preset | undefined,
  source: string,
  data: Buffer,
  decodeRaster: boolean,
) {
  if (!data.length && source === "openinframap-power") return;
  if (!data.length) throw new AppError("USER_INPUT", "数据源返回空瓦片");
  if (preset?.invalid_tile_sha256?.includes(hash(data)))
    throw new AppError(
      "USER_INPUT",
      "地图源返回暂无地图的占位图片，不能导出；请更换底图",
    );
  if (source === "vector" || preset?.format === "vector") {
    const fields = (bytes: Buffer): [number, number | Buffer][] => {
      let i = 0;
      const result: [number, number | Buffer][] = [];
      const varint = () => {
        let n = 0;
        for (let shift = 0; shift < 70; shift += 7) {
          if (i >= bytes.length) throw new Error();
          const b = bytes[i++]!;
          n += (b & 127) * 2 ** shift;
          if (b < 128) return n;
        }
        throw new Error();
      };
      while (i < bytes.length) {
        const tag = varint(),
          wire = tag & 7;
        if (!Math.floor(tag / 8)) throw new Error();
        let value: number | Buffer;
        if (wire === 0) value = varint();
        else if ([1, 2, 5].includes(wire)) {
          const size = wire === 2 ? varint() : wire === 1 ? 8 : 4;
          if (i + size > bytes.length) throw new Error();
          value = bytes.subarray(i, i + size);
          i += size;
        } else throw new Error();
        result.push([Math.floor(tag / 8), value]);
      }
      return result;
    };
    try {
      const layers = fields(data).filter(([k]) => k === 3);
      if (!layers.length) throw new Error();
      for (const [, layer] of layers) {
        if (!Buffer.isBuffer(layer)) throw new Error();
        const values = new Map(fields(layer));
        const name = values.get(1);
        if (
          !Buffer.isBuffer(name) ||
          ![1, 2].includes(values.get(15) as number)
        )
          throw new Error();
        new TextDecoder("utf-8", { fatal: true }).decode(name);
      }
    } catch {
      throw new AppError(
        "USER_INPUT",
        "地图源返回无效矢量瓦片，请重试或更换底图",
      );
    }
    return;
  }
  try {
    const image = sharp(data, { failOn: "warning" }),
      info = await image.metadata(),
      size = preset?.tile_size ?? 256;
    if (
      !["png", "jpeg", "webp"].includes(info.format ?? "") ||
      info.width !== size ||
      info.height !== size
    )
      throw new Error();
    // Current cache hits need header/size validation, while downloads
    // must also prove the complete raster decodes.
    if (decodeRaster) await image.raw().toBuffer();
  } catch (cause) {
    throw new AppError(
      "USER_INPUT",
      "地图源返回无效图片或错误瓦片尺寸，不能导出；请更换底图",
      { cause },
    );
  }
}

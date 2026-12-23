import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { AppError } from "../../domain/errors.js";
import { MAP_LABEL_FONTS } from "../../shared/map-label.js";
import { rasterReprojectionVersion } from "./raster-reprojection.js";
import { vectorLabelVersion } from "./vector-labels.js";
import {
  type Assets,
  type Vector,
  type Preset,
  hash,
} from "./resource-config.js";

export async function prepareVector(
  {
    root,
    cache,
    assets,
    presets,
  }: {
    root: string;
    cache: string;
    assets: Assets;
    presets: Record<string, Preset>;
  },
  url: string,
  fetcher: (url: string) => Promise<Buffer>,
  refresh: boolean,
) {
  for (const [name, info] of Object.entries(assets.files))
    if (hash(await readFile(path.join(root, name))) !== info.sha256)
      throw new AppError("USER_INPUT", `前端或字体文件校验失败：${name}`);
  const metadata = path.join(cache, `basemap-${hash(url)}.json`);
  let value: Vector | undefined;
  if (!refresh)
    try {
      value = JSON.parse(await readFile(metadata, "utf8")) as Vector;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        throw new AppError("USER_INPUT", "底图缓存无效，请刷新底图");
    }
  value ??= JSON.parse((await fetcher(url)).toString("utf8")) as Vector;
  if (
    !Array.isArray(value.tiles) ||
    !value.tiles.length ||
    !value.tiles.every(
      (u) => typeof u === "string" && u.startsWith("https:"),
    ) ||
    !Array.isArray(value.vector_layers) ||
    !["transportation", "water", "landcover"].every((id) =>
      value!.vector_layers.some((l) => l.id === id),
    )
  )
    throw new AppError(
      "USER_INPUT",
      "需要 OpenMapTiles schema；Shortbread 尚无适配器",
    );
  await atomic(metadata, Buffer.from(JSON.stringify(value)));
  // Browser URLs must change when source configuration or derived pixels change.
  const httpVersion = hash(
    JSON.stringify([
      "map-http-v1",
      value,
      presets,
      rasterReprojectionVersion,
      vectorLabelVersion,
      MAP_LABEL_FONTS,
    ]),
  );

  return { vector: value, httpVersion };
}

async function atomic(file: string, data: Buffer) {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, data, { flush: true });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
}

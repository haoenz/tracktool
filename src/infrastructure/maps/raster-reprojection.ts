import { parentPort, Worker, workerData } from "node:worker_threads";
import sharp from "sharp";
import { LruStore } from "../../domain/lru.js";
import { AppError, errorInfo } from "../../domain/errors.js";
import { displayCoordinate } from "../../shared/coordinates.js";

export const rasterReprojectionVersion = "gcj02-wgs84-v2";
type Tile = [number, number, number, number];
const latitude = (y: number) =>
  (Math.atan(Math.sinh(Math.PI * (1 - 2 * y))) * 180) / Math.PI;
function outsideShift([z, x, y]: Tile) {
  const n = 2 ** z;
  // gcoord's WGS84 → GCJ-02 gate. Use full tile edges so a boundary tile
  // always takes the per-pixel path.
  return (
    ((x + 1) / n) * 360 - 180 < 72.004 ||
    (x / n) * 360 - 180 > 137.8347 ||
    latitude(y / n) < 0.8293 ||
    latitude((y + 1) / n) > 55.8271
  );
}

/** Inverse mapping uses the forward WGS84 → GCJ02 transform, avoiding holes. */
function mapping([z, x, y, size]: Tile) {
  const count = 2 ** z,
    world = count * size;
  const positions = new Float64Array(size * size * 2);
  const needed = new Map<number, [number, number]>();
  const wrap = (n: number) => ((n % world) + world) % world;
  const snap = (n: number) =>
    Math.abs(n - Math.round(n)) < 1e-7 ? Math.round(n) : n;
  for (let row = 0; row < size; row++) {
    const lat = latitude((y * size + row + 0.5) / world);
    for (let col = 0; col < size; col++) {
      const lon = ((x * size + col + 0.5) / world) * 360 - 180;
      const [lng, latitude] = displayCoordinate([lon, lat], "gcj02");
      const px = snap(((lng + 180) / 360) * world - 0.5);
      const py = snap(
        ((1 - Math.asinh(Math.tan((latitude * Math.PI) / 180)) / Math.PI) / 2) *
          world -
          0.5,
      );
      const index = (row * size + col) * 2;
      positions[index] = px;
      positions[index + 1] = py;
      const left = Math.floor(px),
        top = Math.floor(py);
      for (let sy = top; sy <= Math.ceil(py); sy++) {
        if (sy < 0 || sy >= world) continue;
        const ty = Math.floor(sy / size);
        for (let sx = left; sx <= Math.ceil(px); sx++) {
          const tx = Math.floor(wrap(sx) / size),
            id = ty * count + tx;
          if (!needed.has(id)) needed.set(id, [tx, ty]);
        }
      }
    }
  }
  return { positions, sources: [...needed.values()] };
}
async function resample(
  [z, , , size]: Tile,
  { positions, sources }: ReturnType<typeof mapping>,
  tiles: Uint8Array[],
) {
  const count = 2 ** z,
    world = count * size;
  const images = new Map<number, Buffer>();
  await Promise.all(
    sources.map(async ([tx, ty], i) => {
      const image = await sharp(tiles[i]!)
        .toColourspace("srgb")
        .ensureAlpha()
        .raw()
        .toBuffer();
      images.set(ty * count + tx, image);
    }),
  );
  const output = Buffer.alloc(size * size * 4);
  for (let row = 0; row < size; row++) {
    for (let col = 0; col < size; col++) {
      const index = row * size + col;
      const px = positions[index * 2]!,
        py = positions[index * 2 + 1]!;
      const left = Math.floor(px),
        top = Math.floor(py),
        dx = px - left,
        dy = py - top;
      let alpha = 0,
        red = 0,
        green = 0,
        blue = 0;
      for (let oy = 0; oy < 2; oy++) {
        const sy = top + oy;
        if (sy < 0 || sy >= world) continue;
        for (let ox = 0; ox < 2; ox++) {
          const weight = (ox ? dx : 1 - dx) * (oy ? dy : 1 - dy);
          if (!weight) continue;
          const sx = (((left + ox) % world) + world) % world,
            data = images.get(
              Math.floor(sy / size) * count + Math.floor(sx / size),
            )!;
          const offset = ((sy % size) * size + (sx % size)) * 4;
          // Premultiplied interpolation prevents dark fringes around transparent labels.
          const a = data[offset + 3]! * weight;
          alpha += a;
          red += data[offset]! * a;
          green += data[offset + 1]! * a;
          blue += data[offset + 2]! * a;
        }
      }
      if (alpha) {
        output[index * 4] = Math.round(red / alpha);
        output[index * 4 + 1] = Math.round(green / alpha);
        output[index * 4 + 2] = Math.round(blue / alpha);
        output[index * 4 + 3] = Math.round(alpha);
      }
    }
  }
  return sharp(output, { raw: { width: size, height: size, channels: 4 } })
    .png()
    .toBuffer();
}

type Request = { tile: Tile; images?: Uint8Array[] };
type Reply =
  | { sources: [number, number][] }
  | { png: Uint8Array }
  | { error: ReturnType<typeof errorInfo> };
if (parentPort && workerData?.rasterReprojection === true) {
  const plans = new LruStore<string, ReturnType<typeof mapping>>(
    8,
    16 * 1024 ** 2,
    (p) => p.positions.byteLength,
  );
  parentPort.on("message", async ({ tile, images }: Request) => {
    try {
      const key = tile.join("/");
      let plan = plans.get(key);
      if (!plan) {
        plan = mapping(tile);
        plans.set(key, plan);
      }
      parentPort!.postMessage(
        images
          ? { png: await resample(tile, plan, images) }
          : { sources: plan.sources },
      );
    } catch (error) {
      parentPort!.postMessage({ error: errorInfo(error) });
    }
  });
}

/** MapResources limits callers to two jobs, including their source tile downloads. */
export class RasterWorkers {
  private slots: { worker: Worker; busy: boolean }[] = [];
  async render(
    z: number,
    x: number,
    y: number,
    size: number,
    load: (x: number, y: number) => Promise<Buffer>,
  ) {
    const tile: Tile = [z, x, y, size];
    if (outsideShift(tile))
      return sharp(await load(x, y))
        .png()
        .toBuffer();
    // Reuse the first idle worker to keep adjacent layer requests on the same mapping cache.
    let slot = this.slots.find((s) => !s.busy);
    if (!slot) {
      if (this.slots.length >= 2)
        throw new AppError("TOOL", "栅格重投影队列已满");
      const worker = new Worker(
        new URL("./raster-reprojection.js", import.meta.url),
        { execArgv: [], workerData: { rasterReprojection: true } },
      );
      slot = { worker, busy: false };
      this.slots.push(slot);
      worker.on("error", () => {});
      worker.once("exit", () => {
        this.slots = this.slots.filter((s) => s.worker !== worker);
      });
    }
    slot.busy = true;
    const worker = slot.worker;
    const call = (request: Request) =>
      new Promise<Reply>((resolve, reject) => {
        if (worker.threadId < 0) {
          reject(new AppError("TOOL", "栅格重投影工作线程已退出"));
          return;
        }
        const finish = (reply: Reply) => {
          cleanup();
          resolve(reply);
        };
        const exit = () => {
          cleanup();
          reject(new AppError("TOOL", "栅格重投影工作线程已退出"));
        };
        const fail = (error: Error) => {
          cleanup();
          reject(error);
        };
        const cleanup = () => {
          worker.off("message", finish);
          worker.off("exit", exit);
          worker.off("error", fail);
        };
        worker.once("message", finish);
        worker.once("exit", exit);
        worker.once("error", fail);
        try {
          worker.postMessage(request);
        } catch (error) {
          cleanup();
          reject(error);
        }
      });
    try {
      const plan = await call({ tile });
      if ("error" in plan)
        throw new AppError(plan.error.code, plan.error.message);
      if (!("sources" in plan))
        throw new AppError("TOOL", "无法计算栅格瓦片采样位置");
      const images = await Promise.all(
        plan.sources.map(([tx, ty]) => load(tx, ty)),
      );
      const result = await call({ tile, images });
      if ("error" in result)
        throw new AppError(result.error.code, result.error.message);
      if (!("png" in result)) throw new AppError("TOOL", "无法重投影栅格瓦片");
      return Buffer.from(result.png);
    } catch (error) {
      await worker.terminate();
      throw error;
    } finally {
      slot.busy = false;
    }
  }
  async close() {
    await Promise.all(this.slots.splice(0).map((s) => s.worker.terminate()));
  }
}

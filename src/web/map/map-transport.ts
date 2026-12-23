import maplibregl from "maplibre-gl";
import type { MapConfig, MapPreset } from "../../shared/map.js";
import { directOrigins, tileUrl } from "../../shared/tile-url.js";
import { request } from "../api/api.js";
import {
  mapEpoch,
  preferences,
  stats,
  MiB,
  storageError,
} from "../cache/cache-options.js";
import { localRead, localWrite } from "../cache/local-store.js";
import { localTile } from "../overview/local-overview.js";
import { checkAccessResponse } from "../api/access-session.js";

const prefix = "tracktool://local";
const cooldown = new Map<string, number>();
let sources = new Map<string, MapPreset>();
export function mapTransport(config: MapConfig) {
  sources = new Map(
    [...config.basemaps, ...config.overlays].map((p) => [p.id, p]),
  );
  return (url: string) => {
    const parsed = new URL(url, location.href);
    if (
      parsed.origin === location.origin &&
      /^\/(tiles|glyphs|api\/overview\/tiles)\//.test(parsed.pathname)
    )
      return { url: prefix + parsed.pathname + parsed.search };
    return { url };
  };
}

function expiry(headers: Headers, now = Date.now()) {
  const control = headers.get("cache-control") ?? "";
  if (/\bno-(store|cache)\b/i.test(control) || headers.get("vary") === "*")
    return 0;
  const max = /\bmax-age\s*=\s*"?(\d+)/i.exec(control);
  const age = Number(headers.get("age") ?? 0) * 1000;
  const date = Date.parse(headers.get("date") ?? "");
  const start = Math.min(now - age, Number.isFinite(date) ? date : now);
  const expires = headers.get("expires");
  return max
    ? start + Number(max[1]) * 1000
    : expires
      ? Date.parse(expires)
      : start + 86400000;
}

async function verifyImage(data: ArrayBuffer, preset: MapPreset) {
  if (preset.direct?.invalid?.length) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
    if (
      preset.direct.invalid.includes(
        Array.from(digest, (n) => n.toString(16).padStart(2, "0")).join(""),
      )
    )
      throw new Error("图源返回占位图");
  }
  const image = await createImageBitmap(new Blob([data]));
  if (image.width !== preset.tile_size || image.height !== preset.tile_size) {
    image.close();
    throw new Error("图源瓦片尺寸异常");
  }
  return image;
}
async function loadResource(url: URL, signal: AbortSignal) {
  const key = url.pathname + url.search,
    epoch = mapEpoch;
  const tile = /^\/tiles\/([\w-]+)\/(\d+)\/(\d+)\/(\d+)\.png$/.exec(
    url.pathname,
  );
  const preset = tile ? sources.get(tile[1]!) : undefined;
  const cache = preferences.maps && url.searchParams.has("v");
  stats.mapReads++;
  if (cache) {
    const saved = await localRead("maps", key).catch(storageError);
    signal.throwIfAborted();
    if (saved) {
      try {
        const data =
          preset && typeof createImageBitmap === "function"
            ? await verifyImage(saved.data, preset)
            : saved.data;
        stats.mapHits++;
        stats.mapBytes += saved.data.byteLength;
        return { data, expires: new Date(saved.expires!).toUTCString() };
      } catch {
        void localWrite("maps", preferences.maps * MiB, [], [key]).catch(
          storageError,
        );
      }
    }
  }
  const mode = preferences.mode;
  const eligible =
    mode !== "server" &&
    tile &&
    preset?.direct &&
    preset.format !== "vector" &&
    preset.crs === url.searchParams.get("crs") &&
    (cooldown.get(preset.id) ?? 0) <= Date.now();
  const load = async (direct: boolean) => {
    signal.throwIfAborted();
    let response: Response;
    if (direct && tile && preset?.direct) {
      const target = new URL(
        tileUrl(
          preset.direct,
          Number(tile[2]),
          Number(tile[3]),
          Number(tile[4]),
        ),
      );
      if (!directOrigins.includes(target.origin))
        throw new Error("不支持直连此图源");
      response = await fetch(target, {
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "strict-origin",
        signal: AbortSignal.any([signal, AbortSignal.timeout(3500)]),
      });
    } else {
      response = await fetch(key, {
        signal:
          eligible && mode === "prefer-server"
            ? AbortSignal.any([signal, AbortSignal.timeout(5000)])
            : signal,
        redirect: "error",
      });
    }
    checkAccessResponse(response.status, response.headers.get("content-type"));
    if (!response.ok) throw new Error(`地图资源加载失败（${response.status}）`);
    const data = await response.arrayBuffer();
    const image =
      direct && preset ? await verifyImage(data, preset) : undefined;
    if (signal.aborted) {
      image?.close();
      signal.throwIfAborted();
    }
    if (direct) {
      stats.direct++;
      stats.directBytes += data.byteLength;
    } else {
      stats.server++;
      stats.serverBytes += data.byteLength;
    }
    const expires = expiry(response.headers);
    if (cache && epoch === mapEpoch && expires > Date.now()) {
      // MapLibre may transfer the original buffer to its worker immediately.
      void localWrite("maps", preferences.maps * MiB, [
        { key, data: image ? data : data.slice(0), expires },
      ]).catch(storageError);
    }
    return {
      data: image ?? data,
      expires:
        expires > Date.now() ? new Date(expires).toUTCString() : undefined,
    };
  };
  if (!eligible) return load(false);
  const directFirst = mode === "auto";
  try {
    return await load(directFirst);
  } catch {
    signal.throwIfAborted();
    if (directFirst) cooldown.set(preset.id, Date.now() + 60_000);
    stats.fallback++;
    return load(!directFirst);
  }
}
maplibregl.addProtocol("tracktool", async ({ url }, { signal }) => {
  const parsed = new URL(url);
  if (parsed.host !== "local") throw new Error("无效地图地址");
  if (
    /^\/api\/overview\/tiles\/[a-f0-9]{32}\/\d+\/\d+\/\d+\.pbf$/.test(
      parsed.pathname,
    )
  ) {
    const tile = await localTile(parsed.pathname, signal);
    signal.throwIfAborted();
    if (tile) {
      stats.localTiles++;
      return { data: tile };
    }
    stats.remoteTiles++;
    return {
      data: await (
        await request(parsed.pathname, undefined, signal)
      ).arrayBuffer(),
    };
  }
  if (!/^\/(tiles|glyphs)\//.test(parsed.pathname))
    throw new Error("无效地图资源");
  return loadResource(parsed, signal);
});

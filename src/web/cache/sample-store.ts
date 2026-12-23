import { ANALYSIS_VERSION } from "../../shared/track-analysis.js";
import {
  sampleVersion,
  maxSampleBytes,
  decodeSamples,
} from "../../shared/sample-codec.js";
import { localRead, localWrite } from "./local-store.js";

export const analysisPrefix = (archive: string) =>
  "analysis/" + ANALYSIS_VERSION + "/" + archive + "/";
const prefix = "samples-" + sampleVersion + "/";
export const refPrefix = (archive: string) => prefix + archive + "/refs/";
export const refKey = (archive: string, sha: string) =>
  refPrefix(archive) + sha;
export const samplesKey = (archive: string, hash: string) =>
  prefix + archive + "/objects/" + hash;

export async function verifySamples(data: ArrayBuffer, hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash) || data.byteLength > maxSampleBytes)
    throw new Error("采样数据无效");
  if (globalThis.crypto?.subtle && (await contentHash(data)) !== hash)
    throw new Error("采样内容校验失败");
}
export async function contentHash(data: ArrayBuffer) {
  if (!globalThis.crypto?.subtle) return;
  const actual = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(actual), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("");
}
export async function sampleHash(archive: string, sha: string, touch: boolean) {
  const ref = await localRead("tracks", refKey(archive, sha), touch);
  if (!ref) return;
  const hash = new TextDecoder().decode(ref.data);
  if (/^[a-f0-9]{64}$/.test(hash)) return hash;
  reportDamage(archive, sha);
}

const channelName = "tracktool-sample-repair";
function reportDamage(archive: string, sha: string) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(channelName);
  channel.postMessage({ archive, sha });
  channel.close();
}
export function onSampleDamage(notify: (archive: string, sha: string) => void) {
  if (typeof BroadcastChannel === "undefined") return;
  const channel = new BroadcastChannel(channelName);
  channel.onmessage = ({ data }) => notify(data?.archive, data?.sha);
  return () => channel.close();
}

export async function readSamples(
  archive: string,
  sha: string,
  columns: Parameters<typeof decodeSamples>[1],
  touch = false,
  knownHash?: string,
) {
  const hash = knownHash ?? (await sampleHash(archive, sha, touch));
  if (!hash) return;
  const item = await localRead("tracks", samplesKey(archive, hash), touch);
  if (!item) {
    reportDamage(archive, sha);
    return;
  }
  try {
    const raw = await gunzip(item.data, maxSampleBytes);
    await verifySamples(raw.buffer, hash);
    return decodeSamples(raw, columns);
  } catch (error) {
    // Evict the bytes as well as the reference so the next sync downloads
    // a fresh object instead of re-linking the corrupt one by hash.
    await localWrite(
      "tracks",
      Number.MAX_SAFE_INTEGER,
      [],
      [refKey(archive, sha), samplesKey(archive, hash)],
    ).catch(() => {});
    reportDamage(archive, sha);
    throw error;
  }
}
export async function gunzip(data: ArrayBuffer, limit: number) {
  const reader = new Blob([data])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"))
    .getReader();
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let bytes = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("采样数据过大");
    }
    chunks.push(value);
  }
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

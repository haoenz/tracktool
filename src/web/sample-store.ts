import {
  sampleVersion,
  maxSampleBytes,
  decodeSamples,
} from "../shared/sample-codec.js";
import { localRead, localWrite } from "./local-store.js";

const prefix = "samples-" + sampleVersion + "/";
export const refPrefix = (archive: string) => prefix + archive + "/refs/";
export const refKey = (archive: string, sha: string) =>
  refPrefix(archive) + sha;
export const samplesKey = (archive: string, hash: string) =>
  prefix + archive + "/objects/" + hash;

export async function verifySamples(data: ArrayBuffer, hash: string) {
  if (!/^[0-9a-f]{64}$/.test(hash) || data.byteLength > maxSampleBytes)
    throw new Error("采样数据无效");
  if (globalThis.crypto?.subtle) {
    const actual = await crypto.subtle.digest("SHA-256", data);
    if (
      Array.from(new Uint8Array(actual), (v) =>
        v.toString(16).padStart(2, "0"),
      ).join("") !== hash
    )
      throw new Error("采样内容校验失败");
  }
}
export async function readSamples(
  archive: string,
  sha: string,
  columns: Parameters<typeof decodeSamples>[1],
  touch = false,
) {
  const ref = await localRead("tracks", refKey(archive, sha), touch);
  if (!ref) return;
  const hash = new TextDecoder().decode(ref.data);
  const item = await localRead("tracks", samplesKey(archive, hash), touch);
  if (!item) return;
  try {
    await verifySamples(item.data, hash);
    return await inflate(item.data, columns);
  } catch (error) {
    // Evict the bytes as well as the reference so the next sync downloads
    // a fresh object instead of re-linking the corrupt one by hash.
    await localWrite(
      "tracks",
      Number.MAX_SAFE_INTEGER,
      [],
      [refKey(archive, sha), samplesKey(archive, hash)],
    ).catch(() => {});
    throw error;
  }
}
async function inflate(
  data: ArrayBuffer,
  columns: Parameters<typeof decodeSamples>[1],
) {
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
    if (bytes > maxSampleBytes) {
      await reader.cancel();
      throw new Error("采样数据过大");
    }
    chunks.push(value);
  }
  return decodeSamples(
    new Uint8Array(await new Blob(chunks).arrayBuffer()),
    columns,
  );
}

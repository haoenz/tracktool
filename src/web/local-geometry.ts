import type { OverviewEntry } from "../shared/overview.js";
import { unpackGeometry } from "../shared/packed.js";
import { localRead } from "./local-store.js";

export function objectKey(archive: string, entry: OverviewEntry) {
  return `v1/${archive}/${entry.display_key ?? entry.sha256}`;
}
export async function readGeometry(
  archive: string,
  entry: OverviewEntry,
  touch = true,
) {
  const row = await localRead("tracks", objectKey(archive, entry), touch);
  if (!row) return;
  const bytes = await new Response(
    new Blob([row.data]).stream().pipeThrough(new DecompressionStream("gzip")),
  ).arrayBuffer();
  return unpackGeometry(new Uint8Array(bytes), entry);
}

import { z } from "zod";
import { localWrite, type Store } from "./local-store.js";

export const MiB = 1024 ** 2;
const name = "tracktool-local-cache";
const capacity = z.number().int().min(0).max(4096);
const schema = z.object({
  mode: z.enum(["auto", "prefer-server", "server"]),
  maps: capacity,
  tracks: capacity,
  experiment: z.boolean(),
});
export type Preferences = z.infer<typeof schema>;
function read(): Preferences {
  try {
    const saved = schema.safeParse(
      JSON.parse(localStorage.getItem(name) ?? "null"),
    );
    if (saved.success) return saved.data;
  } catch {
    /* Storage can be disabled. */
  }
  const small =
    typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;
  return {
    mode: "auto",
    maps: small ? 512 : 2048,
    tracks: small ? 256 : 512,
    experiment: true,
  };
}
export let preferences = read();
export const stats = {
  mapHits: 0,
  mapReads: 0,
  mapBytes: 0,
  direct: 0,
  directBytes: 0,
  server: 0,
  serverBytes: 0,
  fallback: 0,
  analysisHits: 0,
  analysisReads: 0,
  progress: undefined as { completed: number; total: number } | undefined,
  trackHits: 0,
  trackReads: 0,
  packedBytes: 0,
  localTiles: 0,
  remoteTiles: 0,
  sync: "等待轨迹概览",
  error: "",
};
export function storageError() {
  stats.error = "浏览器存储不可用或空间不足，未命中的资源将通过网络读取。";
}
export const changes = new EventTarget();
export let mapEpoch = 0;
export async function clearLocal(store: Store) {
  if (store === "maps") mapEpoch++;
  else changes.dispatchEvent(new Event("stop"));
  await localWrite(store, 0);
  stats.error = "";
}
export async function configure(next: Preferences) {
  preferences = schema.parse(next);
  try {
    localStorage.setItem(name, JSON.stringify(preferences));
  } catch {
    storageError();
  }
  mapEpoch++;
  changes.dispatchEvent(new Event("stop"));
  try {
    await Promise.all(
      (["maps", "tracks"] as const).map((store) =>
        localWrite(store, preferences[store] * MiB),
      ),
    );
  } finally {
    changes.dispatchEvent(new Event("sync"));
  }
}

import type { GeometryCatalog } from "../../shared/packed.js";
import type { OverviewStatus } from "../../shared/overview.js";
import { request } from "../api/api.js";
import { localRead, localWrite } from "./local-store.js";
import { contentHash } from "./content-hash.js";
import {
  decodeCatalogResponse,
  parseCatalog,
  matchesCatalog,
} from "./catalog.js";

export const catalogKey = (status: OverviewStatus) =>
  "catalog-v4/" + status.archiveId;

export async function restoreCatalog(
  status: OverviewStatus,
  signal: AbortSignal,
) {
  const cached = await localRead("tracks", catalogKey(status));
  if (!cached || signal.aborted) return;
  if (cached.checksum && (await contentHash(cached.data)) !== cached.checksum)
    return;
  signal.throwIfAborted();
  return parseCatalog(JSON.parse(new TextDecoder().decode(cached.data)));
}

export async function downloadCatalog(
  status: OverviewStatus,
  previous: GeometryCatalog | undefined,
  signal: AbortSignal,
  budget: () => number,
) {
  const base =
    previous &&
    previous.version !== status.version &&
    previous.archiveId === status.archiveId
      ? previous
      : undefined;
  const url = "/api/overview/catalog?version=" + status.version;
  async function fetchCatalog(base?: GeometryCatalog) {
    const query = base?.snapshot
      ? "&base=" + base.version + "&since=" + base.snapshot
      : "";
    const response: unknown = await (
      await request(url + query, undefined, signal)
    ).json();
    return decodeCatalogResponse(response, status, base);
  }
  let catalog: GeometryCatalog;
  try {
    catalog = await fetchCatalog(base);
    if (!matchesCatalog(catalog, status))
      throw new Error("轨迹目录增量版本不符");
  } catch (error) {
    if (!base || signal.aborted) throw error;
    catalog = await fetchCatalog();
  }
  if (!matchesCatalog(catalog, status))
    throw new Error("轨迹目录与当前版本不符");
  const data = new TextEncoder().encode(JSON.stringify(catalog)).buffer;
  await localWrite(
    "tracks",
    budget(),
    [{ key: catalogKey(status), data, checksum: await contentHash(data) }],
    [],
    signal,
  );
  return catalog;
}

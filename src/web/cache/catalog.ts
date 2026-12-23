import { snapshotInput, type GeometryCatalog } from "../../shared/packed.js";
import { z } from "zod";
import {
  overviewById,
  OverviewCrs,
  OverviewExtentSchema,
  OverviewEntry,
  OverviewVersion,
  type OverviewStatus,
} from "../../shared/overview.js";
import { contentHash } from "./content-hash.js";

const catalogSchema = z.object({
  version: OverviewVersion,
  snapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  archiveId: z.string(),
  crs: OverviewCrs,
  entries: z.array(OverviewEntry),
  fragments: z.record(
    z.string(),
    z.object({
      visible: OverviewExtentSchema.optional(),
      tunnels: OverviewExtentSchema.optional(),
    }),
  ),
});

export function parseCatalog(data: unknown): GeometryCatalog {
  const catalog = catalogSchema.parse(data);
  if (
    overviewById(catalog.entries).size !== catalog.entries.length ||
    catalog.entries.some(
      (e) => !e.error && !Object.hasOwn(catalog.fragments, e.id),
    )
  )
    throw new Error("轨迹目录版本或条目不匹配");
  return catalog;
}

export function matchesCatalog(
  catalog: GeometryCatalog | undefined,
  status?: OverviewStatus,
): catalog is GeometryCatalog {
  return (
    !!catalog &&
    catalog.version === status?.version &&
    catalog.snapshot === status.snapshot &&
    catalog.archiveId === status.archiveId &&
    catalog.crs === status.crs &&
    catalog.entries.length === status.summary?.entries
  );
}

export async function decodeCatalogResponse(
  response: unknown,
  status: OverviewStatus,
  base?: GeometryCatalog,
) {
  if (
    !base ||
    !response ||
    typeof response !== "object" ||
    !("base" in response)
  )
    return parseCatalog(response);
  if (response.base !== base.version) throw new Error("轨迹目录基准版本不匹配");
  if (!("upserts" in response)) {
    if (base.snapshot !== status.snapshot || base.crs === status.crs)
      throw new Error("轨迹目录基准内容不匹配");
    return parseCatalog({ ...response, entries: base.entries });
  }
  const patch = catalogSchema
    .omit({ entries: true })
    .extend({
      since: z.literal(base.snapshot!),
      removed: z.array(z.string()),
      upserts: z.array(
        z.object({
          at: z.number().int().nonnegative(),
          entry: OverviewEntry,
        }),
      ),
    })
    .parse(response);
  const changed = new Set([
    ...patch.removed,
    ...patch.upserts.map((u) => u.entry.id),
  ]);
  const entries = base.entries.filter((e) => !changed.has(e.id));
  const fragments = { ...base.fragments };
  for (const id of changed) delete fragments[id];
  // Updated positions are relative to the final, ordered snapshot.
  const result: OverviewEntry[] = [];
  let offset = 0;
  for (const { at, entry } of patch.upserts) {
    if (at < result.length || at - result.length > entries.length - offset)
      throw new Error("轨迹目录增量位置无效");
    while (result.length < at) result.push(entries[offset++]!);
    result.push(entry);
  }
  const merged = parseCatalog({
    ...patch,
    entries: result.concat(entries.slice(offset)),
    fragments: { ...fragments, ...patch.fragments },
  });
  if (
    globalThis.crypto?.subtle &&
    (await contentHash(
      new TextEncoder().encode(snapshotInput(merged.archiveId, merged.entries))
        .buffer,
    )) !== merged.snapshot
  )
    throw new Error("轨迹目录增量校验失败");
  return merged;
}

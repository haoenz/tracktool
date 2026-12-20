import { z } from "zod";
import { TRACK_KINDS } from "./track-style.js";

const categories = z
  .array(z.enum(TRACK_KINDS))
  .min(1, "至少选择一个行程类别")
  .max(TRACK_KINDS.length)
  .refine(
    (values) => new Set(values).size === values.length,
    "行程类别不能重复",
  );

export const CollectionSizeRequestSchema = z
  .object({
    categories,
    entries: z.array(z.string().min(1).max(4096)).min(1).optional(),
  })
  .strict();
export type CollectionSizeRequest = z.infer<typeof CollectionSizeRequestSchema>;
export type CollectionSizes = {
  regularBytes: number;
  lightweightBytes: number;
  matched: number;
  regularSkipped: number;
  lightweightSkipped: number;
  sameEntries: boolean;
};

const rdpToleranceMeters = z.number().finite().nonnegative().optional();

const collectionOptions = z
  .object({
    singlePlacemark: z.boolean(),
    includePlacemarkSamples: z.boolean().optional(),
    lightweight: z.boolean().optional(),
    keepAltitude: z.boolean().optional(),
    categories,
    rdpToleranceMeters,
  })
  .strict()
  .refine(
    (o) =>
      o.lightweight
        ? o.singlePlacemark &&
          !o.includePlacemarkSamples &&
          !o.rdpToleranceMeters
        : !o.keepAltitude,
    "轻量化仅支持单个地标，不能同时导出逐点数据或简化轨迹。保留海拔选项仅用于轻量化导出。",
  );
export type CollectionOptions = z.infer<typeof collectionOptions>;

export const CollectionOptionsSchema = z.union([
  collectionOptions,
  // Stored task requests may still use the previous edition selector.
  z
    .object({
      edition: z.enum(["desktop", "mobile"]),
      categories,
      rdpToleranceMeters,
    })
    .strict()
    .transform(({ edition, ...options }): CollectionOptions => ({
      singlePlacemark: edition === "mobile",
      ...options,
    })),
]);

export function collectionTargets(options?: CollectionOptions) {
  return TRACK_KINDS.filter(
    (category) => !options || options.categories.includes(category),
  ).flatMap((category) =>
    (options ? [options.singlePlacemark] : [false, true]).map(
      (singlePlacemark) => ({
        category,
        singlePlacemark,
        name: options?.lightweight
          ? `${category}.Lightweight.kml`
          : singlePlacemark
            ? `${category}.${options ? "SinglePlacemark" : "Mobile"}.kml`
            : `${category}.kml`,
      }),
    ),
  );
}

import { CacheCapacitySchema } from "./cache-capacity.js";
import { z } from "zod";
import { EXPORT_FORMATS, COMPRESSION_PRESETS } from "./export-format.js";
import { TRACK_KINDS } from "./track-style.js";

export const DEFAULT_EXPORT_CACHE_MIB = 512;
export const ExportCacheCapacitySchema = CacheCapacitySchema;
export const ExportCacheSettingsSchema = z
  .object({
    enabled: z.boolean(),
    capacityMiB: ExportCacheCapacitySchema,
    readOnly: z.boolean(),
  })
  .strict();
export const ExportCacheUpdateSchema = z.union([
  ExportCacheSettingsSchema.pick({ enabled: true }),
  ExportCacheSettingsSchema.pick({ capacityMiB: true }),
]);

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
    omitEmptyCategories: z.boolean().optional(),
    entries: z.array(z.string().min(1).max(4096)).min(1).optional(),
  })
  .strict();
export const ExportPreparationSchema = CollectionSizeRequestSchema.pick({
  entries: true,
}).extend({
  encoding: z
    .object({
      format: z.enum(EXPORT_FORMATS),
      compression: z.enum(COMPRESSION_PRESETS),
    })
    .strict()
    .optional(),
});
export type ExportPreparation = z.infer<typeof ExportPreparationSchema>;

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
    omitEmptyCategories: z.boolean().optional(),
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

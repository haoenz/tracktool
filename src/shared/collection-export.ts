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

const rdpToleranceMeters = z.number().finite().nonnegative().optional();

const collectionOptions = z
  .object({
    singlePlacemark: z.boolean(),
    includePlacemarkSamples: z.boolean().optional(),
    categories,
    rdpToleranceMeters,
  })
  .strict();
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
        name: singlePlacemark
          ? `${category}.${options ? "SinglePlacemark" : "Mobile"}.kml`
          : `${category}.kml`,
      }),
    ),
  );
}

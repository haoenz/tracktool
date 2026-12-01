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

export const CollectionOptionsSchema = z.union([
  z
    .object({ singlePlacemark: z.boolean(), categories, rdpToleranceMeters })
    .strict(),
  // Stored task requests may still use the previous edition selector.
  z
    .object({
      edition: z.enum(["desktop", "mobile"]),
      categories,
      rdpToleranceMeters,
    })
    .strict()
    .transform(({ edition, ...options }) => ({
      singlePlacemark: edition === "mobile",
      ...options,
    })),
]);
export type CollectionOptions = z.infer<typeof CollectionOptionsSchema>;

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

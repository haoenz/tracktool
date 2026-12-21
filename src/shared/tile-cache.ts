import { z } from "zod";

import { CacheCapacitySchema } from "./cache-capacity.js";
export const TileCacheCapacitySchema = CacheCapacitySchema;
export const TileCacheSettingsSchema = z.object({
  capacityMiB: TileCacheCapacitySchema,
  readOnly: z.boolean(),
});
export type TileCacheSettings = z.infer<typeof TileCacheSettingsSchema>;

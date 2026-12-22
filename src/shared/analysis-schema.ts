import { z } from "zod";
import { MAX_SPEED_SAMPLES } from "./speed-profile.js";

const finite = z.number().finite();
const nonnegative = finite.nonnegative();
const count = nonnegative.int().max(2_000_000);
const ratio = finite.min(0).max(1);
const sampleSchema = z
  .object({
    segment: count,
    longitude: finite.min(-180).max(180),
    latitude: finite.min(-90).max(90),
    distance_m: nonnegative,
    time_ms: finite.nullable(),
    altitude: finite.nullable(),
    speed: nonnegative.nullable(),
    speed_spike: z.boolean().optional(),
  })
  .strict();
export const summarySchema = z
  .object({
    distance_m: nonnegative,
    points: count,
    segments: count,
    start_ms: finite.nullable(),
    end_ms: finite.nullable(),
    elapsed_s: nonnegative.nullable(),
    moving_s: nonnegative.nullable(),
    average_kmh: nonnegative.nullable(),
    moving_average_kmh: nonnegative.nullable(),
    max_kmh: nonnegative.nullable(),
    min_altitude: finite.nullable(),
    max_altitude: finite.nullable(),
    ascent_m: nonnegative.nullable(),
    descent_m: nonnegative.nullable(),
    terrain: z
      .object({ ascent: ratio, descent: ratio, flat: ratio })
      .strict()
      .nullable(),
    elevation_coverage: ratio,
    time_complete: z.boolean(),
    time_issues: z
      .object({
        missing: z.boolean(),
        duplicate: z.boolean(),
        reversed: z.boolean(),
      })
      .strict(),
    excluded_speed_intervals: count,
    speed_range: z
      .object({ min: nonnegative, max: nonnegative, full_max: nonnegative })
      .strict()
      .refine((r) => r.min <= r.max && r.max <= r.full_max)
      .nullable(),
    speed_source: z.enum(["recorded", "derived", "mixed"]).nullable(),
    sampled: z.boolean(),
  })
  .strict();
export const profileSchema = z.array(sampleSchema).max(10001);
export const resultSchema = summarySchema.extend({ samples: profileSchema });
export const speedProfileSchema = summarySchema.extend({
  samples: z.array(sampleSchema).max(MAX_SPEED_SAMPLES),
});

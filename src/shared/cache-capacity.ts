import { z } from "zod";

export const CACHE_LIMIT_MIB = 4096;
export const CacheCapacitySchema = z.number().int().min(0).max(CACHE_LIMIT_MIB);

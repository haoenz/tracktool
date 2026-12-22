import { pointLimit } from "../../shared/packed.js";
import { z } from "zod";
import {
  OverviewBounds,
  OverviewExtentSchema,
  OverviewCrs,
  OverviewEntry,
  OverviewSummary,
  OverviewVersion,
} from "../../shared/overview.js";
export const FORMAT = 10;
export const LIMITS = {
  diskBytes: 512 * 1024 ** 2,
  buildBytes: 128 * 1024 ** 2,
  memoryBytes: 32 * 1024 ** 2,
  memoryTiles: 512,
  indexTiles: 4096,
  indexHeapBytes: 256 * 1024 ** 2,
  tileBytes: 4 * 1024 ** 2,
  points: 3_000_000,
  entries: 50_000,
  detailPoints: pointLimit,
};
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const Fragment = z.object({
  key: hash,
  hash,
  bytes: z.number().int().nonnegative(),
  visible: OverviewExtentSchema.optional(),
  tunnels: OverviewExtentSchema.optional(),
});
export type Fragment = z.infer<typeof Fragment>;
export const Manifest = z.object({
  format: z.literal(FORMAT),
  version: OverviewVersion,
  fingerprint: hash,
  snapshot: hash,
  sourceHash: hash,
  archiveId: z.string(),
  revision: z.number().int(),
  crs: OverviewCrs,
  createdAt: z.number(),
  geometryBytes: z.number(),
  fragments: z.record(z.string(), Fragment),
  bounds: OverviewBounds.nullable(),
  summary: OverviewSummary,
  entries: z.array(OverviewEntry).max(LIMITS.entries),
});
export type Manifest = z.infer<typeof Manifest>;
export interface SourceStamp {
  sourceHash: string;
  archiveId: string;
  revision: number;
}
export interface BuildRequest {
  source: string;
  root: string;
  crs: OverviewCrs;
  fingerprint: string;
  stamp: SourceStamp;
  budget: number;
  previousVersion?: string;
  siblingVersion?: string;
}
export type OverviewCommand =
  | { op: "build"; request: BuildRequest }
  | {
      op: "tile";
      root: string;
      z: number;
      x: number;
      y: number;
      indexTiles: number;
      fragments: string[];
    }
  | { op: "current"; source: string; id: string }
  | {
      op: "samples";
      source: string;
      root: string;
      version: string;
      ids: string[];
      index: boolean;
      codec: 1 | 2;
    }
  | { op: "packed"; root: string; version: string; ids: string[] }
  | { op: "detail"; root: string; version: string; id: string }
  | {
      op: "bounds";
      root: string;
      version: string;
      ids: string[];
      showTunnels: boolean;
    };

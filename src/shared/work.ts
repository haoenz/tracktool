import { z } from "zod";
import { CollectionOptionsSchema } from "./collection-export.js";
import { DeleteRequestSchema } from "./archive-actions.js";
import { TaskEventSchema, TaskSchema } from "./contracts.js";
import { COMPRESSION_PRESETS, EXPORT_FORMATS } from "./export-format.js";
import {
  EditApplySchema,
  EditRequestSchema,
  StoredEditRequestSchema,
} from "./track-edit.js";
export const OPERATIONS = {
  "archive:init": "建立归档",
  "archive:import-zip": "导入 ZIP",
  "archive:status": "归档状态",
  "archive:push": "轨迹入库",
  "archive:fill-locations": "补全入库轨迹的起终点行政区",
  "archive:download": "下载轨迹",
  "archive:delete": "删除轨迹及历史",
  "archive:backup": "导出展示压缩包",
  "archive:rebuild": "聚合导出",
  "archive:recover": "恢复中断操作",
  "track:preview": "轨迹编辑预览",
  "track:apply": "应用轨迹编辑",
} as const;
export type Operation = keyof typeof OPERATIONS;
export const READ_OPERATIONS: readonly string[] = ["archive:status"];
const text = z.string().max(4096),
  nonnegative = z.number().finite().nonnegative();
export const WorkRequestSchema = z
  .object({
    operation: z.enum(Object.keys(OPERATIONS) as [Operation, ...Operation[]]),
    inputs: z.array(text.min(1)).max(500).default([]),
    archive: text.optional(),
    output: text.optional(),
    options: z
      .object({
        collection: CollectionOptionsSchema.optional(),
        format: z.enum(EXPORT_FORMATS).optional(),
        compression: z.enum(COMPRESSION_PRESETS).optional(),
        category: z.enum(["Default", "Train", "Flight"]).optional(),
        retainUploads: z.boolean().optional(),
        importFiles: z
          .array(
            z
              .object({
                path: text.min(1),
                tag: text.min(1).optional(),
                name: z
                  .string()
                  .min(1)
                  .max(240)
                  .regex(/^[^/\\:\x00-\x1f]+\.kml$/i)
                  .optional(),
              })
              .strict(),
          )
          .max(500)
          .optional(),
        keep: z.boolean().optional(),
        name: text.optional(),
        entries: z.array(text.min(1)).min(1).optional(),
        entryId: text.optional(),
        locations: z
          .object({
            archiveId: text.min(1),
            entryIds: z.array(text.min(1)).min(1),
          })
          .strict()
          .optional(),
        versionId: text.optional(),
        deletion: DeleteRequestSchema.optional(),
        trackPreview: z
          .object({ id: z.string().uuid(), request: EditRequestSchema })
          .strict()
          .optional(),
        trackApply: EditApplySchema.optional(),
      })
      .strict()
      .default({}),
  })
  .strict();
export type WorkRequest = z.infer<typeof WorkRequestSchema>;
export type ImportLocations = NonNullable<WorkRequest["options"]["locations"]>;
export type ImportDuplicate =
  | { kind: "batch"; filename: string }
  | {
      kind: "current" | "history";
      filename: string;
      version: number;
      hasMultipleVersions: boolean;
    };
export interface ImportItem {
  duplicate?: ImportDuplicate;
  path: string;
  member?: string;
  entryId?: string;
  category?: string;
  tag?: string;
  sourceTag?: string;
  status: "new" | "duplicate" | "conflict" | "invalid";
  reason: string;
}
export const WorkOutputSchema = z.object({
  paths: z.array(z.string()),
  temporary: z.boolean().optional(),
  data: z.unknown().optional(),
  committed: z.boolean().optional(),
  locationTaskId: z.string().uuid().optional(),
});
export type WorkOutput = z.infer<typeof WorkOutputSchema>;
// Responses must contain normalized inputs/options; request defaults must not hide omissions.
const TaskRequestSchema = WorkRequestSchema.extend({
  operation: z.enum([
    ...WorkRequestSchema.shape.operation.options,
    "kml:type",
    "kml:set-tag",
    "kml:split",
    "kml:prune",
    "kml:merge",
    "kml:fill-altitude",
  ] as const),
  inputs: WorkRequestSchema.shape.inputs.removeDefault(),
  options: WorkRequestSchema.shape.options.removeDefault().extend({
    tag: text.optional(),
    create: z.boolean().optional(),
    trackPreview: z
      .object({ id: z.string().uuid(), request: StoredEditRequestSchema })
      .strict()
      .optional(),
    auto: z.boolean().optional(),
    points: z.array(text).max(1000).optional(),
    gapSeconds: nonnegative.optional(),
    gapMeters: nonnegative.optional(),
    speedMps: nonnegative.optional(),
    jumpMeters: nonnegative.optional(),
    returnMeters: nonnegative.optional(),
    maxSeconds: nonnegative.optional(),
    connected: z.boolean().optional(),
  }),
});
export const WorkTaskSchema = TaskSchema.extend({
  uploadsCleaned: z.boolean().optional(),
  exportsCleaned: z.boolean().optional(),
  downloadedFiles: z.array(z.number().int().nonnegative()).optional(),
  request: TaskRequestSchema,
  previewId: z.string().min(1).optional(),
  expiresAt: z.iso.datetime().optional(),
  output: WorkOutputSchema.optional(),
  events: z.array(
    z.object({
      sequence: z.number().int().nonnegative(),
      event: TaskEventSchema,
    }),
  ),
  cancelRequested: z.boolean(),
});
export type WorkTask = z.infer<typeof WorkTaskSchema>;
export interface UploadResult {
  id: string;
  directory: string;
  files: string[];
  bytes: number;
}

export function executableOperation(value: string): value is Operation {
  return Object.hasOwn(OPERATIONS, value);
}
export function operationLabel(value: string): string {
  return executableOperation(value)
    ? OPERATIONS[value]
    : `${value}（未知操作）`;
}

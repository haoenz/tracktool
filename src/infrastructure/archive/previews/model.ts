import type { XmlPort } from "../../../services/ports.js";
import { AppError } from "../../../domain/errors.js";
import type {
  SegmentEditResult,
  SegmentInput,
} from "../../../domain/segment-edit.js";
import { MAX_KML_BYTES } from "../../../domain/trackdata.js";
import type {
  EditPreview,
  EditRequest,
  EntrySnapshot,
} from "../../../shared/track-edit.js";
import { EditError } from "../edit-receipt.js";
import type { PublishRequest } from "../versions.js";

export type Artifact = {
  raw: Uint8Array;
  segments: SegmentInput["segments"];
  settings: SegmentInput["settings"];
  path: string;
  state: EntrySnapshot["state"];
};
type WirePublish = Omit<PublishRequest, "outputs"> & {
  outputs: (
    | Exclude<PublishRequest["outputs"][number], { kind: "version" }>
    | (Omit<
        Extract<PublishRequest["outputs"][number], { kind: "version" }>,
        "raw"
      > & { object: number })
  )[];
};
export type Manifest = Omit<EditPreview, "preview_sha256"> & {
  algorithm_version: "edit-preview-v2";
  request: EditRequest;
  publish?: WirePublish;
  objects: { sha256: string; size: number }[];
};
export const SPLIT_JOURNEY_ALGORITHM = "split-journey-v3";
export const noChanges = (): SegmentEditResult["changes"] => ({
  added_points: 0,
  removed_points: 0,
  removed_ranges: [],
  removed_gaps: [],
  before_edges: [],
  after_edges: [],
  warnings: [],
});
export function checkArtifacts(values: Artifact[]) {
  if (values.reduce((n, a) => n + a.raw.length, 0) > MAX_KML_BYTES)
    throw new AppError("USER_INPUT", "预览产物总量超过 128 MiB");
  if (
    values.reduce(
      (n, a) => n + a.segments.reduce((n, s) => n + s.point_count, 0),
      0,
    ) > 2_000_000
  )
    throw new AppError("USER_INPUT", "预览产物总点数超过 200 万");
}
export function fail(reason: string, message: string): never {
  throw new EditError(reason, message);
}

export type TargetRequest = Extract<EditRequest, { target: unknown }>;
export type Operation<K extends EditRequest["operation"]["kind"]> = Extract<
  EditRequest["operation"],
  { kind: K }
>;
export type Transform = (
  raw: Uint8Array,
  operation: Operation<"set_tag" | "fill_altitude">,
  xml: XmlPort,
) => Promise<Uint8Array>;
export type PreparedEdit = {
  artifacts: Artifact[];
  changes: EditPreview["changes"];
  publish?: PublishRequest;
  altitude?: EditPreview["altitude"];
};

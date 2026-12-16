import type { SpeedViewport, SpeedMode } from "../shared/speed-chart.js";
import type {
  DriftOptions,
  PointRange,
  SegmentManifest,
} from "../shared/track-edit.js";
import type { AnalysisParams } from "../domain/track-analysis.js";
import type { TrackAnalysis } from "../shared/track-analysis.js";
import type { Content } from "../domain/archive.js";
import type { EditOperation, EditResult } from "../domain/kml-edit.js";
import type { TrackData } from "../domain/trackdata.js";
import type {
  SegmentInput,
  SegmentEdit,
  SegmentEditResult,
} from "../domain/segment-edit.js";
import type { ConfigData } from "../domain/config.js";
import type { Task, TaskEvent } from "../shared/contracts.js";
export interface ConfigStore {
  set?(key: string, value: string): Promise<ConfigData>;
  load(): Promise<ConfigData>;
}
export type XmlOperation =
  | { kind: "import-line" }
  | { kind: "content" }
  | { kind: "import-summary"; source: string }
  | { kind: "edit"; operation: EditOperation }
  | {
      kind: "segment-edit";
      input: Omit<SegmentInput, "raw">;
      operation: SegmentEdit;
      seed: string;
      additional: SegmentInput[];
    }
  | {
      kind: "split-journey";
      input: Omit<SegmentInput, "raw">;
      outputs: string[][];
      seed: string;
    }
  | {
      kind: "drift";
      segments: SegmentManifest[];
      segment_id: string;
      options: DriftOptions;
    }
  | { kind: "tracks"; source: string }
  | {
      kind: "analysis";
      params?: AnalysisParams;
      viewport?: SpeedViewport;
      speedMode?: SpeedMode;
    }
  | { kind: "inspect" }
  | { kind: "rename"; name: string };
export type XmlResult = {
  name: string;
  placemarks: number;
  coordinateNodes: number;
  xml?: string;
  imported_line?: ([number, number] | [number, number, number])[];
  tracks?: TrackData;
  drift?: PointRange[];
  analysis?: TrackAnalysis;
  content?: Content;
  edit?: EditResult;
  segment_edit?: SegmentEditResult;
  journeys?: SegmentEditResult[];
};
export interface XmlPort {
  run(
    bytes: Uint8Array,
    operation: XmlOperation,
    signal?: AbortSignal,
  ): Promise<XmlResult>;
}
/** The task store must implement atomic revision comparison plus event append in one transaction. */
export interface TaskStore {
  create(task: Task): Promise<void>;
  get(id: string): Promise<Task | undefined>;
  update(
    task: Task,
    expectedRevision: number,
    events: readonly TaskEvent[],
  ): Promise<void>;
  interruptUnfinished(): Promise<number>;
}

import type { CollectionOptions } from "../../shared/collection-export.js";
import type { OverviewEntry } from "../../shared/overview.js";
import type { SelectedTrack } from "../../shared/map.js";
export interface LightJob {
  archiveId: string;
  rows: OverviewEntry[];
  options: CollectionOptions;
}
export interface LightResult {
  files: { name: string; blob: Blob }[];
  original: number;
  kept: number;
  preview: SelectedTrack[];
  partial: boolean;
}

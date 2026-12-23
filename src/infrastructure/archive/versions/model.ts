import type { Category } from "../../../domain/archive.js";
import type {
  EntrySnapshot,
  EntryState,
  OperationKind,
  SegmentSource,
  Presentation,
  SegmentManifest,
  VersionRef,
} from "../../../domain/track-version.js";

export type SourceLocation = {
  container: string;
  member: string | null;
  display_name: string;
  source_role: "imported_file" | "earlier_candidate" | "verified_original";
  evidence: Record<string, unknown>;
};
export type VersionOutput = {
  kind: "version";
  entry_id?: string;
  raw: Uint8Array;
  path: string;
  category: Category | null;
  origin?: "imported" | "derived";
  state?: EntryState;
  settings?: Presentation;
  source_kinds?: Record<number, SegmentManifest["source_kind"]>;
  segment_ids?: string[];
  sources?: SegmentSource[];
  location?: SourceLocation;
};
type Output =
  | VersionOutput
  | { kind: "presentation"; entry_id: string; settings: Presentation }
  | { kind: "state"; entry_id: string; state: EntryState };
export type PublishRequest = {
  archive_id: string;
  request_key: string;
  kind: OperationKind;
  algorithm_version: string;
  params: Record<string, unknown>;
  inputs: VersionRef[];
  outputs: Output[];
  historical_inputs?: { version_id: string; sha256: string }[];
};
export type PublishResult = { operation_id: string; entries: EntrySnapshot[] };
export type SourceLinkRequest = {
  archive_id: string;
  request_key: string;
  locations: {
    version_id: string;
    sha256: string;
    location: SourceLocation;
  }[];
  lineage?: {
    version_id: string;
    segment_id: string;
    source: Omit<SegmentSource, "ordinal">;
  }[];
};

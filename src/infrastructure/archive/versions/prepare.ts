import type Database from "better-sqlite3";
import { memberDate, memberName } from "../../../domain/archive.js";
import { AppError } from "../../../domain/errors.js";
import type {
  EntrySnapshot,
  Manifest,
  Presentation,
} from "../../../domain/track-version.js";
import type { TrackAnalysis } from "../../../shared/track-analysis.js";
import { presentationFromDocument } from "../../xml/display.js";
import { buildManifest, unavailableManifest } from "../../xml/manifest.js";
import { sampleVerifier, withCheckedVersion } from "../verify-samples.js";
import { analyzeDocument, needsAnalysis } from "../analysis-ingest.js";
import { stableId } from "../identity.js";

import type { PublishRequest, VersionOutput } from "./model.js";

/** One document parse supplies the manifest, presentation and statistics. */
function parseVersionOutput(
  db: Database.Database,
  output: VersionOutput,
  version: string,
  sha256: string,
  verify: ReturnType<typeof sampleVerifier>,
): {
  manifest: Manifest;
  presentation?: Presentation;
  analysis?: TrackAnalysis;
} {
  return withCheckedVersion(
    output.path,
    output.raw,
    (doc, checked) => {
      const { data } = checked;
      if (output.sources) verify(checked, output.sources);
      const manifest = buildManifest(
        doc,
        (n) => stableId(`${version}:segment:${n}`),
        data,
      );
      if (manifest.status === "ready") {
        if (output.segment_ids) {
          if (
            output.segment_ids.length !== manifest.segments.length ||
            new Set(output.segment_ids).size !== output.segment_ids.length ||
            output.segment_ids.some((id) => !id || id.length > 200)
          )
            throw new AppError("USER_INPUT", "片段标识必须与完整输出清单一致");
          manifest.segments.forEach((segment, index) => {
            segment.segment_id = output.segment_ids![index]!;
          });
        }
        for (const [ordinal, kind] of Object.entries(
          output.source_kinds ?? {},
        )) {
          const segment = manifest.segments[Number(ordinal)];
          if (!segment) throw new AppError("USER_INPUT", "未知的来源片段");
          segment.source_kind = kind;
        }
      }
      return {
        manifest,
        presentation:
          manifest.status === "ready"
            ? presentationFromDocument(doc, manifest.segments)
            : undefined,
        analysis:
          manifest.status === "ready" && needsAnalysis(db, sha256)
            ? analyzeDocument(doc, data)
            : undefined,
      };
    },
    output.origin === "imported" && output.location?.member !== null
      ? (error) => ({ manifest: unavailableManifest(error) })
      : undefined,
  );
}

export function prepareOutputs(
  db: Database.Database,
  request: PublishRequest,
  operation: string,
  digests: ReadonlyMap<Uint8Array, string>,
  before: ReadonlyMap<string, EntrySnapshot>,
) {
  const verify = sampleVerifier(
    db,
    request.kind,
    request.inputs[0]?.version_id,
  );
  const prepared = request.outputs.map((output, index) => {
    const old = output.entry_id ? before.get(output.entry_id) : undefined;
    if (output.entry_id && !old)
      throw new AppError("USER_INPUT", "每个变更行程都需要当前来源引用");
    const entryId = old?.entry_id ?? stableId(`${operation}:entry:${index}`);
    const version =
      output.kind === "version"
        ? stableId(`${operation}:version:${index}`)
        : old!.version_id;
    const entry: EntrySnapshot = {
      entry_id: entryId,
      version_id: version,
      presentation_id:
        output.kind === "state"
          ? old!.presentation_id
          : stableId(`${operation}:presentation:${index}`),
      generation: (old?.generation ?? 0) + 1,
      path: output.kind === "version" ? memberName(output.path) : old!.path,
      category: output.kind === "version" ? output.category : old!.category,
      filename_date:
        output.kind === "version"
          ? memberDate(
              output.path,
              request.kind !== "import" && old?.path !== output.path,
            )
          : old!.filename_date,
      sha256:
        output.kind === "version" ? digests.get(output.raw)! : old!.sha256,
      state:
        output.kind === "presentation"
          ? old!.state
          : (output.state ?? "active"),
    };
    if (output.kind === "version" && !entry.path.toLowerCase().endsWith(".kml"))
      throw new AppError("USER_INPUT", "轨迹库条目必须是 KML");
    const parsed =
      output.kind === "version"
        ? parseVersionOutput(db, output, version, entry.sha256, verify)
        : undefined;
    return {
      output,
      old: old ?? null,
      entry,
      manifest: parsed?.manifest ?? null,
      presentation: parsed?.presentation,
      analysis: parsed?.analysis,
    };
  });
  if (new Set(prepared.map((p) => p.entry.entry_id)).size !== prepared.length)
    throw new AppError("USER_INPUT", "输出行程重复");
  return prepared;
}

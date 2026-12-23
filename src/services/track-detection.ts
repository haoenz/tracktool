import { AppError } from "../domain/errors.js";
import { bindSegments, detectSegmentGaps } from "../domain/presentation.js";
import type { XmlPort } from "./ports.js";
import type { SegmentInput } from "../domain/segment-edit.js";
import type { DriftOptions } from "../shared/track-edit.js";

type DetectionRequest = { segment_id: string } & (
  | { kind: "drift"; options: DriftOptions }
  | { kind: "gaps"; options: { gapSeconds: number; gapMeters: number } }
);
export async function detectTrackSegment(
  xml: XmlPort,
  input: SegmentInput,
  request: DetectionRequest,
  signal?: AbortSignal,
) {
  if (request.kind === "drift") {
    const result = await xml.run(
      input.raw,
      {
        kind: "drift",
        segments: input.segments,
        segment_id: request.segment_id,
        options: request.options,
      },
      signal,
    );
    return { ranges: result.drift! };
  }
  const data = (
    await xml.run(
      input.raw,
      {
        kind: "tracks",
        source: "detect",
      },
      signal,
    )
  ).tracks!;
  const segment = bindSegments(data, input.segments).find(
    (s) => s.segment_id === request.segment_id,
  );
  if (!segment) throw new AppError("USER_INPUT", "未知段");
  const candidates = detectSegmentGaps(segment, request.options);
  return {
    after_point_indices: candidates.map((point) => point.after_point_index),
    candidates,
  };
}

import { importLine } from "./import-line.js";
import { bindSegments, detectSegmentDrift } from "../../domain/presentation.js";
import { analyzeTrack } from "../../domain/track-analysis.js";
import { executeEdit, readContent } from "./edit.js";
import { composeGroups, editSegments } from "./segment-edit.js";
import { parentPort } from "node:worker_threads";
import { readTrackData, readCheckedTrack } from "./trackdata.js";
import { pointCount } from "../../domain/trackdata.js";
import { executeXml, withDocument } from "./document.js";
import { AppError, errorInfo } from "../../domain/errors.js";
import type { XmlOperation } from "../../services/ports.js";

type Job = { id: number; bytes: Uint8Array; operation: XmlOperation };
type Reply = {
  id: number;
  result?: unknown;
  error?: ReturnType<typeof errorInfo>;
};

function run(
  bytes: Uint8Array,
  operation: XmlOperation,
): {
  result: unknown;
  transfer?: ArrayBuffer[];
} {
  if (operation.kind === "analysis") {
    const data = withDocument(bytes, (doc) =>
      readTrackData(doc, "", {
        includeSpeeds: operation.speedMode !== "derived",
      }),
    );
    return {
      result: {
        name: data.name,
        placemarks: data.tracks.length,
        coordinateNodes: pointCount(data),
        analysis: analyzeTrack(data, operation.params, operation.viewport),
      },
    };
  }
  if (operation.kind === "import-summary")
    return {
      result: withDocument(bytes, (doc) => {
        const { data } = readCheckedTrack(doc, operation.source);
        const points = pointCount(data);
        if (!points) throw new AppError("USER_INPUT", "KML 中没有有效轨迹点");
        return {
          name: data.name,
          placemarks: data.tracks.length,
          coordinateNodes: points,
          content: readContent(doc),
        };
      }),
    };
  if (operation.kind === "drift") {
    const data = withDocument(bytes, (doc) =>
      readTrackData(doc, "detect", { includeSpeeds: true }),
    );
    const segment = bindSegments(data, operation.segments).find(
      (s) => s.segment_id === operation.segment_id,
    );
    if (!segment) throw new AppError("USER_INPUT", "未知段");
    return {
      result: {
        name: data.name,
        placemarks: data.tracks.length,
        coordinateNodes: pointCount(data),
        drift: detectSegmentDrift(segment, operation.options),
      },
    };
  }
  if (operation.kind === "tracks") {
    const data = withDocument(bytes, (doc) =>
      readTrackData(doc, operation.source),
    );
    const buffers = data.tracks.flatMap((track) =>
      track.segments.flatMap((segment) =>
        [segment.longitude, segment.latitude, segment.altitude, segment.time_us]
          .filter((value) => value !== null)
          .map((value) => value.buffer as ArrayBuffer),
      ),
    );
    return {
      result: {
        name: data.name,
        placemarks: data.tracks.length,
        coordinateNodes: pointCount(data),
        tracks: data,
      },
      transfer: buffers,
    };
  }
  if (operation.kind === "import-line")
    return {
      result: {
        name: "",
        placemarks: 1,
        coordinateNodes: 1,
        imported_line: importLine(bytes),
      },
    };
  if (operation.kind === "split-journey") {
    const input = { ...operation.input, raw: bytes };
    const journeys = composeGroups(
      input,
      [],
      operation.outputs.map((ids, index) => ({
        segments: ids.map((segment_id) => ({
          segment_id,
          version_id: input.version_id,
        })),
        seed: `${operation.seed}:${index}`,
      })),
    );
    return {
      result: { name: "", placemarks: 0, coordinateNodes: 0, journeys },
      transfer: journeys.map((result) => result.raw.buffer as ArrayBuffer),
    };
  }
  if (operation.kind === "segment-edit")
    return {
      result: {
        name: "",
        placemarks: 0,
        coordinateNodes: 0,
        segment_edit: editSegments(
          { ...operation.input, raw: bytes },
          operation.operation,
          operation.seed,
          operation.additional,
        ),
      },
    };
  if (operation.kind === "content" || operation.kind === "edit")
    return {
      result: {
        name: "",
        placemarks: 0,
        coordinateNodes: 0,
        ...(operation.kind === "content"
          ? { content: withDocument(bytes, readContent) }
          : { edit: executeEdit(bytes, operation.operation) }),
      },
    };
  return { result: executeXml(bytes, operation) };
}

// A long-lived worker: parsing state is per message, so the thread and its
// libxml2 wasm instance are shared across jobs instead of re-created each time.
parentPort?.on("message", (job: Job) => {
  const reply: Reply = { id: job.id };
  let transfer: ArrayBuffer[] | undefined;
  try {
    const value = run(job.bytes, job.operation);
    reply.result = value.result;
    transfer = value.transfer;
  } catch (error) {
    reply.error = errorInfo(error);
  }
  parentPort?.postMessage(reply, transfer ?? []);
});

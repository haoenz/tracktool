import { importLine } from "./import-line.js";
import type { XmlDocument } from "libxml2-wasm";
import {
  checkedEdit,
  keptRanges,
  insertSettings,
  splitSettings,
  type SegmentEditResult,
  type SegmentInput,
} from "../../domain/segment-edit.js";
import { MAX_KML_BYTES, MAX_POINTS } from "../../domain/trackdata.js";
import { xmlText } from "../../domain/kml-edit.js";
import { bindSegments } from "../../domain/presentation.js";
import { stableId } from "../archive/identity.js";
import { withDocument, namespaces } from "./document.js";
import { readManifest } from "./manifest.js";
import { readTrackData } from "./trackdata.js";
import { displayMetadata, stripDisplay } from "./display-metadata.js";
import { placemarkGeometries } from "./placemark-samples.js";
import {
  elements,
  ns,
  fail,
  bytes,
  canonical,
  token,
  replaceText,
  patch,
  render,
  locateSegment,
} from "./segments/document.js";
import { sampleTemplate } from "./segments/sample-template.js";
import {
  lineage,
  validateInput,
  finish,
  initialChanges,
} from "./segments/result.js";
import { composeGroups } from "./segments/compose.js";

export { locateSegment } from "./segments/document.js";
export { composeGroups } from "./segments/compose.js";

/** Core single-journey editor. Input bytes and presentation snapshots are never mutated. */
export function editSegments(
  input: SegmentInput,
  operation: unknown,
  seed: string,
  additional: SegmentInput[] = [],
): SegmentEditResult {
  const op = checkedEdit(operation);
  if (op.kind === "compose")
    return composeGroups(input, additional, [
      { segments: op.segments, seed },
    ])[0]!;
  const clean = (source: SegmentInput): SegmentInput =>
    withDocument(source.raw, (doc) => {
      if (!displayMetadata(doc).length) return source;
      stripDisplay(doc);
      const raw = bytes(doc.toString({ encoding: "utf-8" }));
      const manifest = readManifest(raw, (i) => source.segments[i]!.segment_id);
      if (manifest.status !== "ready") fail("Cannot edit display KML");
      return {
        ...source,
        raw,
        segments: manifest.segments.map((s, i) => ({
          ...s,
          source_kind: source.segments[i]!.source_kind,
        })),
      };
    });
  // Presentation-only updates preserve exact stored bytes, including export metadata.
  if (op.kind !== "presentation") {
    input = clean(input);
    additional = additional.map(clean);
  }
  if (
    input.raw.length + additional.reduce((n, s) => n + s.raw.length, 0) >
    MAX_KML_BYTES
  )
    fail("Composition inputs exceed 128 MiB");
  validateInput(input);
  const changes = initialChanges(input);
  const ids = input.segments.map((s) => s.segment_id),
    kinds = input.segments.map((s) => s.source_kind);
  const sources = input.segments.flatMap((s, i) => lineage(input, s, i));
  if (op.kind === "presentation") {
    changes.removed_gaps = input.settings.gaps.filter(
      (old) =>
        !op.settings.gaps.some(
          (e) =>
            e.from === old.from && e.to === old.to && e.reason === old.reason,
        ),
    );
    return finish(input.raw, ids, kinds, op.settings, sources, changes);
  }
  return withDocument(input.raw, (doc) => {
    const nodes = input.segments.map((s) => locateSegment(doc, s));
    let settings = structuredClone(input.settings);
    const patches: { mark: string; replacement: string }[] = [];
    if (op.kind === "draw") {
      const lines = [op, ...(op.additional_lines ?? [])];
      const additions = lines.map((line, index) => ({
        after: line.after_segment_id,
        id: stableId(index ? `${seed}:draw:${index}` : `${seed}:draw`),
      }));
      const inserted = insertSettings(settings, additions);
      settings = inserted.settings;
      changes.removed_gaps = inserted.removed;
      const data = new Map(
        bindSegments(readTrackData(doc), input.segments).map((s) => [
          s.segment_id,
          s,
        ]),
      );
      const features: string[] = [];
      const kmlNs = xmlText(ns(doc).kml);
      let totalPoints = input.segments.reduce(
        (sum, s) => sum + s.point_count,
        0,
      );
      for (const [index, line] of lines.entries()) {
        let coordinates = line.coordinates.map((p) => [...p]);
        if (line.import_kml) {
          if (line.snap_start || line.snap_end) fail("导入轨迹不能吸附端点");
          coordinates = importLine(bytes(line.import_kml));
        }
        totalPoints += coordinates.length;
        if (totalPoints > MAX_POINTS) fail("补绘后超过轨迹点数上限");
        for (const [end, snap] of [
          [0, line.snap_start],
          [coordinates.length - 1, line.snap_end],
        ] as const) {
          if (!snap) continue;
          const target = data.get(snap.segment_id);
          if (!target) fail("Unknown snap segment");
          const i =
              snap.endpoint === "start" ? 0 : target!.longitude.length - 1,
            alt = target!.altitude?.[i];
          coordinates[end] = [target!.longitude[i]!, target!.latitude[i]!];
          if (alt !== undefined && Number.isFinite(alt))
            coordinates[end]!.push(alt);
          sources.push({
            ordinal: ids.length,
            source_version_id: input.version_id,
            source_segment_id: snap.segment_id,
            start: i,
            end_exclusive: i + 1,
            evidence_kind: "manual",
            evidence: { snap_endpoint: end },
          });
        }
        features.push(
          `<Placemark xmlns="${kmlNs}"><name>补绘</name><LineString><coordinates>${coordinates.map((p) => p.join(",")).join(" ")}</coordinates></LineString></Placemark>`,
        );
        ids.push(additions[index]!.id);
        kinds.push("hand_drawn");
        changes.added_points += coordinates.length;
      }
      appendFeature(doc, features.join(""), patches);
    } else {
      const at = ids.indexOf(op.segment_id);
      if (at < 0) fail("Unknown segment ID");
      const s = input.segments[at]!,
        node = nodes[at]!,
        select = sampleTemplate(node, s.point_count);
      const namespace = ns(doc);
      const placemark = node.get("ancestor::kml:Placemark[1]", namespace);
      const arrays = elements(
        placemark?.find("./kml:ExtendedData//gx:SimpleArrayData", namespace) ??
          [],
      );
      if (
        arrays.length &&
        (op.kind === "split_segment" ||
          placemark!.find(placemarkGeometries, namespace).length !== 1)
      )
        fail("地标级逐点数组无法唯一分配到多个几何，不能安全编辑");
      if (op.kind === "split_segment") {
        const cuts = [...op.after_point_indices].sort((a, b) => a - b);
        if (
          new Set(cuts).size !== cuts.length ||
          cuts.at(-1)! >= s.point_count - 1
        )
          fail("Split boundaries must be unique and precede the last point");
        let start = 0;
        const ranges = [...cuts.map((i) => i + 1), s.point_count].map((end) => {
          const r = { start, end };
          start = end;
          return r;
        });
        const children = ranges.map((_, i) =>
          stableId(`${seed}:split:${s.segment_id}:${i}`),
        );
        const fragments = ranges.map((range, i) =>
          select([range], `tt-${children[i]}`),
        );
        let replacement = fragments.join("");
        const parent = node.parent!;
        if (parent.name === "Placemark" && parent.namespaceUri === ns(doc).kml)
          replacement = `<MultiGeometry xmlns="${xmlText(ns(doc).kml)}">${replacement}</MultiGeometry>`;
        else if (!(
          (parent.name === "MultiTrack" &&
            parent.namespaceUri === namespaces.gx) ||
          (parent.name === "MultiGeometry" &&
            parent.namespaceUri === ns(doc).kml)
        ))
          fail("Unsupported geometry container for internal split");
        if (parent.name === "MultiTrack") {
          for (const n of elements(parent.find("./gx:interpolate", ns(doc))))
            replaceText(n, "0");
          changes.warnings.push(
            "Native MultiTrack interpolation disabled at the split container",
          );
        }
        patches.push(patch(node, replacement));
        const reasons = new Map(
          op.gap_annotations?.map(({ after_point_index, reason }) => [
            after_point_index,
            reason,
          ]),
        );
        settings = splitSettings(
          settings,
          s.segment_id,
          children,
          cuts.map((point) => reasons.get(point)),
        );
        ids.splice(at, 1, ...children);
        kinds.splice(at, 1, ...children.map(() => s.source_kind));
        sources.splice(
          0,
          sources.length,
          ...input.segments.flatMap((seg, i) =>
            i === at
              ? ranges.flatMap((range, j) =>
                  lineage(input, seg, i + j, [range]),
                )
              : lineage(input, seg, i > at ? i + children.length - 1 : i),
          ),
        );
      } else {
        const ranges = keptRanges(op.ranges, s.point_count);
        for (const array of arrays) {
          const values = elements(array.find("./gx:value", namespace));
          if (values.length !== s.point_count)
            fail("地标级逐点数组长度与轨迹点数不一致");
          let range = 0;
          for (const [i, value] of values.entries()) {
            while (range < ranges.length && i >= ranges[range]!.end) range++;
            if (range === ranges.length || i < ranges[range]!.start)
              value.remove();
          }
        }
        const removed = settings.gaps.filter(
          (gap) =>
            (gap.from === s.segment_id &&
              ranges.at(-1)!.end !== s.point_count) ||
            (gap.to === s.segment_id && ranges[0]!.start !== 0),
        );
        if (removed.length) {
          settings = {
            ...settings,
            gaps: settings.gaps.filter((gap) => !removed.includes(gap)),
          };
          changes.removed_gaps.push(...removed);
          changes.warnings.push(
            "中断端点已改变，相关原因标注已清除，请重新确认。",
          );
        }
        patches.push(patch(node, select(ranges)));
        sources.splice(
          0,
          sources.length,
          ...input.segments.flatMap((seg, i) =>
            lineage(input, seg, i, i === at ? ranges : undefined),
          ),
        );
        if (op.kind === "prune") {
          changes.removed_ranges = op.ranges.map((r) => ({
            segment_id: s.segment_id,
            ...r,
          }));
          changes.removed_points = op.ranges.reduce(
            (n, r) => n + r.end - r.start,
            0,
          );
        }
      }
    }
    return finish(render(doc, patches), ids, kinds, settings, sources, changes);
  });
}
function appendFeature(
  doc: XmlDocument,
  feature: string,
  patches: { mark: string; replacement: string }[],
) {
  const container = elements(
    doc.root.find("./kml:Document | ./kml:Folder", ns(doc)),
  )[0];
  if (container) {
    const mark = token();
    container.addComment(mark);
    patches.push({ mark: `<!--${mark}-->`, replacement: feature });
  } else {
    const placemarks = elements(doc.root.find("./kml:Placemark", ns(doc)));
    if (placemarks.length !== 1) fail("Expected one KML root feature");
    const node = placemarks[0]!;
    patches.push(
      patch(
        node,
        `<Document xmlns="${xmlText(ns(doc).kml)}">${canonical(node)}${feature}</Document>`,
      ),
    );
  }
}

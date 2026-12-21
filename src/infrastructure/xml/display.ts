import { XmlElement, type XmlDocument } from "libxml2-wasm";
import { createHash, randomUUID } from "node:crypto";
import { AppError } from "../../domain/errors.js";
import { xmlText } from "../../domain/kml-edit.js";
import {
  bindSegments,
  evaluatePresentation,
} from "../../domain/presentation.js";
import type { SegmentInput } from "../../domain/segment-edit.js";
import {
  validatePresentation,
  type Presentation,
  type SegmentManifest,
} from "../../domain/track-version.js";
import {
  DISPLAY_NS,
  displayMetadata,
  stripDisplay,
  type DisplayMetadata,
} from "./display-metadata.js";
import { namespaces, withDocument } from "./document.js";
import {
  collectPlacemarkSamples,
  type PlacemarkSamples,
} from "./placemark-samples.js";
import { simplifyTrack } from "./simplify-track.js";
import { readTrackData } from "./trackdata.js";

function locate(root: XmlElement, path: number[]) {
  let node = root;
  for (const i of path) {
    const child = node.find("./*")[i];
    if (!(child instanceof XmlElement))
      throw new AppError("USER_INPUT", "段定位失效");
    node = child;
  }
  return node;
}
export type KmlBody = { offset: number; length: number; declarations: string };
export type DisplayView = ReturnType<typeof evaluatePresentation>;
export type DisplayCapture = {
  body?: KmlBody;
  onView?: (view: DisplayView) => void;
};

// Scope inherited declarations to this track's folder. Nonstandard default
// namespaces and documents with a DTD use the standalone XML parser instead.
function inheritedDeclarations(root: XmlElement) {
  const ns = root.namespaces;
  if (ns[""] !== namespaces.kml) return;
  const attribute = (name: string, value: string) =>
    ` ${name}="${xmlText(value).replaceAll("\t", "&#9;").replaceAll("\n", "&#10;").replaceAll("\r", "&#13;")}"`;
  const declarations = Object.entries(ns)
    .filter(
      ([prefix, uri]) => prefix && !(prefix === "gx" && uri === namespaces.gx),
    )
    .map(([prefix, uri]) => attribute("xmlns:" + prefix, uri));
  for (const attr of root.attrs)
    if (attr.prefix === "xml" && attr.name !== "id")
      declarations.push(attribute("xml:" + attr.name, attr.content));
  return declarations.join("");
}

/** Keep original sample values and XML references in the presentation export. */
export function displayKml(
  input: SegmentInput,
  showTunnels = true,
  rdpToleranceMeters = 0,
  samples?: PlacemarkSamples,
  capture?: DisplayCapture,
): Buffer {
  return withDocument(input.raw, (doc) => {
    const view = evaluatePresentation(
      bindSegments(readTrackData(doc), input.segments),
      input.settings,
      showTunnels,
    );
    capture?.onView?.(view);
    const nodes = new Map(
      input.segments.map((s) => [s.segment_id, locate(doc.root, s.locator)]),
    );
    stripDisplay(doc);
    const visible = new Set(view.segments.map((s) => s.segment_id));
    const prefix = `tt-${createHash("sha256")
        .update(input.version_id + JSON.stringify(input.settings))
        .digest("hex")
        .slice(0, 24)}`,
      ids = new Map(
        view.segments.map((s, i) => [s.segment_id, `${prefix}-s${i}`]),
      );
    const remap = new Map<string, string>();
    const hidden: XmlElement[] = [];
    for (const [id, node] of nodes) {
      if (!visible.has(id)) hidden.push(node);
      else {
        const old = node.attr("id");
        if (old) {
          remap.set(old.content, ids.get(id)!);
          old.remove();
        }
        node.setAttr("id", ids.get(id)!);
      }
    }
    const collect =
      samples &&
      collectPlacemarkSamples(
        doc,
        new Map(
          view.segments.map((s) => [
            ids.get(s.segment_id)!,
            s.longitude.length,
          ]),
        ),
        remap,
        samples,
      );
    for (const node of hidden) node.remove();
    if (rdpToleranceMeters > 0) {
      for (const segment of view.segments)
        simplifyTrack(
          nodes.get(segment.segment_id)!,
          segment,
          rdpToleranceMeters,
        );
    }
    const used = new Set(ids.values());
    for (const node of doc.find("//*[@id]"))
      if (node instanceof XmlElement) {
        const attr = node.attrs.find((a) => a.name === "id")!;
        const id = attr.content;
        if (used.has(id)) continue;
        const next = `${prefix}-${id}`;
        if (remap.has(id))
          throw new AppError("USER_INPUT", "重复 XML ID 无法安全导出");
        remap.set(id, next);
        attr.content = next;
      }
    // Preserve references to the visible geometries when assigning export IDs.
    for (const node of doc.find("//*"))
      if (node instanceof XmlElement) {
        for (const attr of node.attrs) {
          if (attr.name === "targetId" && remap.has(attr.content))
            attr.content = remap.get(attr.content)!;
          else if (
            attr.content.startsWith("#") &&
            remap.has(attr.content.slice(1))
          )
            attr.content = "#" + remap.get(attr.content.slice(1))!;
        }
        if (
          ["styleUrl", "href"].includes(node.name) &&
          node.content.startsWith("#") &&
          remap.has(node.content.slice(1))
        ) {
          const v = "#" + remap.get(node.content.slice(1))!;
          while (node.firstChild) node.firstChild.remove();
          node.addText(v);
        }
      }
    const ns = { ...namespaces, kml: doc.root.namespaceUri };
    for (const n of doc.find("//gx:interpolate", ns))
      if (n instanceof XmlElement) {
        while (n.firstChild) n.firstChild.remove();
        n.addText("0");
      }
    const metadata: DisplayMetadata = {
      schema: 2,
      segments: view.segments.map((s) => ({
        xml_id: ids.get(s.segment_id)!,
        source_kind: s.source_kind,
      })),
      edges: [],
    };
    const lines: string[] = [];
    const connectionByEdge = new Map(
      view.connections.map((c) => [JSON.stringify([c.from, c.to]), c]),
    );
    for (const [i, e] of input.settings.gaps
      .filter((gap) => visible.has(gap.from) && visible.has(gap.to))
      .entries()) {
      const c = connectionByEdge.get(JSON.stringify([e.from, e.to])),
        line_id = c ? `${prefix}-c${i}` : undefined;
      metadata.edges.push({
        reason: e.reason,
        from: ids.get(e.from)!,
        to: ids.get(e.to)!,
        ...(line_id ? { line_id } : {}),
      });
      if (c)
        lines.push(
          `<Placemark xmlns="${xmlText(ns.kml)}"><name>连接线</name><ExtendedData><Data name="tracktool:source"><value>connection</value></Data></ExtendedData><LineString id="${line_id}"><coordinates>${c.coordinates.map((p) => p.join(",")).join(" ")}</coordinates></LineString></Placemark>`,
        );
    }
    const found = doc.root.get("./kml:Document | ./kml:Folder", ns);
    const container = found instanceof XmlElement ? found : doc.root;
    const marker = `display-${randomUUID()}`;
    container.addComment(marker);
    // Delimit the root contents in the serializer, never by matching XML text.
    // Comments, CDATA and processing instructions may themselves contain tags.
    const declarations = capture && inheritedDeclarations(doc.root);
    const start = `start-${marker}`,
      end = `end-${marker}`;
    if (declarations !== undefined) {
      doc.root.firstChild!.prependComment(start);
      doc.root.addComment(end);
    }
    let out = doc
      .toString({ encoding: "utf-8" })
      .replace(
        `<!--${marker}-->`,
        () =>
          lines.join("") +
          `<tt:display xmlns:tt="${DISPLAY_NS}">${xmlText(JSON.stringify(metadata))}</tt:display>`,
      );
    if (capture && declarations !== undefined) {
      const first = `<!--${start}-->`,
        last = `<!--${end}-->`;
      const i = out.indexOf(first),
        j = out.lastIndexOf(last);
      if (i < 0 || j < i + first.length)
        throw new AppError("TOOL", "无法确定 KML 正文范围");
      const header = out.slice(0, i),
        footer = out.slice(j + last.length);
      const body = out.slice(i + first.length, j);
      if (!header.includes("<!DOCTYPE"))
        capture.body = {
          offset: Buffer.byteLength(header),
          length: Buffer.byteLength(body),
          declarations,
        };
      out = header + body + footer;
    }
    const bytes = Buffer.from(out);
    if (bytes.length > 128 * 1024 ** 2)
      throw new AppError("USER_INPUT", "展示导出超过 128 MiB");
    collect?.();
    return bytes;
  });
}
/** Restore explicit presentation edges using the already parsed import document. */
export function presentationFromDocument(
  doc: XmlDocument,
  segments: SegmentManifest[],
): Presentation | undefined {
  const groups = displayMetadata(doc);
  if (!groups.length) return;
  const byXml = new Map(
    segments.map((s) => [
      locate(doc.root, s.locator).attr("id")?.content,
      s.segment_id,
    ]),
  );
  const order = groups.flatMap((g) =>
    g.segments.map((s) => byXml.get(s.xml_id)!),
  );
  const gaps = groups.flatMap((g) =>
    g.edges.map((e) => ({
      from: byXml.get(e.from)!,
      to: byXml.get(e.to)!,
      reason: e.reason,
    })),
  );
  const imported = new Set(order);
  order.push(
    ...segments
      .filter((s) => !imported.has(s.segment_id))
      .map((s) => s.segment_id),
  );
  return validatePresentation(
    { schema: 1, order, ignored: [], gaps },
    segments.map((s) => s.segment_id),
  );
}

import { randomUUID } from "node:crypto";
import { XmlElement, type XmlDocument, type XmlNode } from "libxml2-wasm";
import { AppError } from "../../../domain/errors.js";
import type { SegmentManifest } from "../../../domain/track-version.js";
import { MAX_KML_BYTES } from "../../../domain/trackdata.js";
import { namespaces } from "../document.js";

export const elements = (nodes: XmlNode[]) =>
  nodes.filter((n): n is XmlElement => n instanceof XmlElement);
export const ns = (doc: XmlDocument) => ({
  ...namespaces,
  kml: doc.root.namespaceUri || namespaces.kml,
});
export const fail = (message: string): never => {
  throw new AppError("USER_INPUT", message);
};
export const bytes = (xml: string) => new TextEncoder().encode(xml);
export const canonical = (node: XmlNode) =>
  node.canonicalizeToString({ withComments: true });
export const token = () => `tracktool-${randomUUID()}`;
export function replaceText(node: XmlElement, text: string) {
  while (node.firstChild) node.firstChild.remove();
  node.addText(text);
}
export function locateSegment(
  doc: XmlDocument,
  s: SegmentManifest,
): XmlElement {
  let node = doc.root;
  for (const index of s.locator) {
    const next = elements(node.find("./*"))[index];
    if (!next) fail("Stale segment locator");
    node = next!;
  }
  const kind =
    node.namespaceUri === namespaces.gx && node.name === "Track"
      ? "gx:Track"
      : node.namespaceUri === doc.root.namespaceUri &&
          node.name === "LineString"
        ? "LineString"
        : null;
  if (kind !== s.geometry_kind)
    fail("Segment locator points to a different geometry");
  return node;
}
/** Patches are inserted as unique comments, then replaced once after XML serialization. */
export function patch(node: XmlElement, replacement: string) {
  const mark = token();
  node.prependComment(mark);
  node.remove();
  return { mark: `<!--${mark}-->`, replacement };
}
export function render(
  doc: XmlDocument,
  patches: { mark: string; replacement: string }[],
) {
  let xml = doc.toString({ encoding: "utf-8" });
  for (const p of patches) {
    if (xml.split(p.mark).length !== 2) fail("Ambiguous XML patch");
    xml = xml.replace(p.mark, () => p.replacement);
  }
  const raw = bytes(xml);
  if (raw.length > MAX_KML_BYTES) fail("Edited KML exceeds 128 MiB");
  return raw;
}

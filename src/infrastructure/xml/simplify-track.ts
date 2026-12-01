import { XmlElement } from "libxml2-wasm";
import { rdpSamples } from "../../domain/rdp.js";
import type { TrackSegment } from "../../domain/trackdata.js";
import { namespaces } from "./document.js";

export function simplifyTrack(
  node: XmlElement,
  segment: TrackSegment,
  toleranceMeters: number,
) {
  const count = segment.longitude.length;
  if (count <= 2) return;
  const ns = { ...namespaces, kml: node.doc.root.namespaceUri };
  const keep = rdpSamples(segment.longitude, segment.latitude, toleranceMeters);
  if (!keep.includes(0)) return;

  // Preserve the whole segment when extensions cannot be mapped to samples unambiguously.
  if (
    node.get(
      "ancestor::kml:Placemark/kml:ExtendedData//gx:SimpleArrayData | .//*[namespace-uri() != namespace-uri(/*) and namespace-uri() != 'http://www.google.com/kml/ext/2.2']",
      ns,
    )
  )
    return;
  const groups = node
    .find(".//gx:SimpleArrayData", ns)
    .map((array) => array.find("./gx:value", ns));
  if (segment.kind === "gx:Track") {
    for (const path of [
      "./gx:coord",
      "./kml:when | ./gx:when",
      "./gx:angles",
    ]) {
      groups.push(node.find(path, ns));
    }
  }
  if (groups.some((group) => group.length && group.length !== count)) return;
  if (segment.kind === "LineString") {
    const coordinates = node.get("./kml:coordinates", ns);
    if (!(coordinates instanceof XmlElement)) return;
    const samples = coordinates.content.trim().split(/\s+/);
    const retained = samples.filter((_, index) => keep[index]).join(" ");
    while (coordinates.firstChild) coordinates.firstChild.remove();
    coordinates.addText(retained);
  }
  for (const group of groups) {
    group.forEach((sample, index) => {
      if (!keep[index]) sample.remove();
    });
  }
}

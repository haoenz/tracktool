import { AppError } from "../../domain/errors.js";
import { XmlElement } from "libxml2-wasm";
import { rdpSamples } from "../../domain/rdp.js";
import type { TrackSegment } from "../../domain/trackdata.js";
import { twoBuluSamples } from "./point-samples.js";
import { namespaces } from "./document.js";

export function simplifyTrack(
  node: XmlElement,
  segment: TrackSegment,
  toleranceMeters: number,
) {
  const count = segment.longitude.length;
  if (count <= 2) return;
  const ns = { ...namespaces, kml: node.doc.root.namespaceUri };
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
  const keep = rdpSamples(segment.longitude, segment.latitude, toleranceMeters);
  if (!keep.includes(0)) return;
  let extension;
  try {
    extension = twoBuluSamples(node, count, ns.kml, "当前段");
  } catch (error) {
    // A legacy segment with ambiguous rows must stay intact, including all coordinates.
    if (error instanceof AppError && error.code === "USER_INPUT") return;
    throw error;
  }
  if (extension) {
    const retained =
      extension.rows.filter((_, i) => keep[i]).join(";") + extension.suffix;
    while (extension.value.firstChild) extension.value.firstChild.remove();
    extension.value.addText(retained);
  }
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

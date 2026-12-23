import { twoBuluSamples } from "../point-samples.js";
import { XmlElement } from "libxml2-wasm";
import type { PointRange } from "../../../domain/segment-edit.js";
import { xmlText } from "../../../domain/kml-edit.js";
import { withDocument, namespaces } from "../document.js";
import {
  elements,
  fail,
  bytes,
  canonical,
  token,
  replaceText,
} from "./document.js";

/** Extract aligned XML samples once: splitting many times does not repeatedly parse the whole track. */
export function sampleTemplate(node: XmlElement, count: number) {
  return withDocument(bytes(canonical(node)), (doc) => {
    const root = doc.root,
      namespacesForNode = { ...namespaces, kml: node.doc.root.namespaceUri };
    const replacements: {
      mark: string;
      values: string[];
      separator: string;
    }[] = [];
    const group = (nodes: XmlElement[], label: string) => {
      if (!nodes.length) return;
      if (nodes.length !== count)
        fail(
          `${label} must have one value per point; refusing ambiguous sample alignment`,
        );
      const mark = token(),
        values = nodes.map((n) => n.toString());
      nodes[0]!.prependComment(mark);
      nodes.forEach((n) => n.remove());
      replacements.push({ mark: `<!--${mark}-->`, values, separator: "" });
    };
    // Unknown repeated extension elements might be sample arrays. Never silently retain misaligned rows.
    for (const parent of [root, ...elements(root.find(".//*"))]) {
      const seen = new Set<string>();
      for (const child of elements(parent.find("./*"))) {
        if ([namespacesForNode.kml, namespaces.gx].includes(child.namespaceUri))
          continue;
        const key = JSON.stringify([child.namespaceUri, child.name]);
        if (seen.has(key))
          fail(
            "Unsupported repeated extension array; explicit sample mapping is required",
          );
        seen.add(key);
      }
    }
    if (root.name === "Track" && root.namespaceUri === namespaces.gx) {
      group(elements(root.find("./gx:coord", namespacesForNode)), "gx:coord");
      group(
        elements(root.find("./kml:when | ./gx:when", namespacesForNode)),
        "when",
      );
      group(elements(root.find("./gx:angles", namespacesForNode)), "gx:angles");
    } else {
      const coords = root.get("./kml:coordinates", namespacesForNode);
      if (!(coords instanceof XmlElement))
        fail("LineString coordinates missing");
      const values = coords!.content.trim().split(/\s+/);
      if (values.length !== count) fail("Point count differs from manifest");
      const mark = token();
      replaceText(coords as XmlElement, mark);
      replacements.push({ mark, values, separator: " " });
    }
    for (const array of root.find(".//gx:SimpleArrayData", namespacesForNode))
      group(
        elements(array.find("./gx:value", namespacesForNode)),
        "gx:SimpleArrayData",
      );
    const extension = twoBuluSamples(
      root,
      count,
      namespacesForNode.kml,
      "当前段",
    );
    if (extension) {
      const mark = token();
      replaceText(extension.value, mark + extension.suffix);
      replacements.push({
        mark,
        values: extension.rows.map(xmlText),
        separator: ";",
      });
    }
    const idMark = token(),
      oldId = root.attr("id")?.content;
    root.attr("id")?.remove();
    root.setAttr("id", idMark);
    const nestedIds = new Map<string, string>();
    for (const element of elements(root.find(".//*[@id]"))) {
      const attr = element.attr("id")!;
      const mark = token();
      if (nestedIds.has(attr.content))
        fail("Duplicate nested XML IDs cannot be split safely");
      nestedIds.set(attr.content, mark);
      attr.content = mark;
    }
    const references = oldId
      ? new Map([...nestedIds, [oldId, idMark]])
      : nestedIds;
    for (const element of [root, ...elements(root.find(".//*"))]) {
      for (const attr of element.attrs) {
        const value = attr.content;
        if (
          attr.name !== "id" &&
          value.startsWith("#") &&
          references.has(value.slice(1))
        )
          attr.content = "#" + references.get(value.slice(1))!;
        else if (attr.name === "targetId" && references.has(value))
          attr.content = references.get(value)!;
      }
      if (
        ["styleUrl", "href"].includes(element.name) &&
        element.namespaceUri === namespacesForNode.kml
      ) {
        const value = element.content.trim();
        if (value.startsWith("#") && references.has(value.slice(1)))
          replaceText(element, "#" + references.get(value.slice(1))!);
      }
    }
    const template = root.toString();
    return (ranges: PointRange[], newId?: string) => {
      let xml = template;
      for (const r of replacements) {
        const values = ranges.flatMap((range) =>
          r.values.slice(range.start, range.end),
        );
        xml = xml.replace(r.mark, () => values.join(r.separator));
      }
      if (newId || oldId)
        xml = xml.replaceAll(idMark, () => xmlText(newId ?? oldId!));
      else xml = xml.replace(` id="${idMark}"`, "");
      for (const [original, mark] of nestedIds)
        xml = xml.replaceAll(mark, () =>
          xmlText(newId ? `${newId}-${original}` : original),
        );
      return xml;
    };
  });
}

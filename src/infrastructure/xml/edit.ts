import { XmlElement, type XmlDocument, type XmlNode } from "libxml2-wasm";
import type { Content } from "../../domain/archive.js";
import { AppError } from "../../domain/errors.js";
import type { EditOperation, EditResult } from "../../domain/kml-edit.js";
import { namespaces, withDocument } from "./document.js";
const ns = (doc: XmlDocument) => ({
  ...namespaces,
  kml: doc.root.namespaceUri || namespaces.kml,
});
const elements = (nodes: XmlNode[]) =>
  nodes.filter((n): n is XmlElement => n instanceof XmlElement);
const replaceText = (node: XmlElement, text: string) => {
  while (node.firstChild) node.firstChild.remove();
  node.addText(text);
};
const directText = (node: XmlNode) => node.get("text()")?.content ?? "";
function value(doc: XmlDocument, name: string): string {
  return (
    doc.get(
      `/kml:kml/kml:Document/kml:ExtendedData/kml:Data[@name='${name}']/kml:value`,
      ns(doc),
    )?.content ?? ""
  );
}
export function readContent(doc: XmlDocument): Content {
  return { tag: value(doc, "TrackTags").trim() };
}
type AltitudeTarget =
  | {
      kind: "coordinates";
      node: XmlElement;
      tuples: string[];
      missing: { index: number; location: [number, number] }[];
    }
  | {
      kind: "coord";
      node: XmlElement;
      tokens: string[];
      location: [number, number];
    };
function coordinateLocation(parts: string[], text: string): [number, number] {
  const lon = Number(parts[0]),
    lat = Number(parts[1]);
  if (
    parts.length < 2 ||
    !Number.isFinite(lon) ||
    !Number.isFinite(lat) ||
    Math.abs(lon) > 180 ||
    Math.abs(lat) > 90
  )
    throw new AppError("USER_INPUT", `坐标无效：${text}`);
  return [lat, lon];
}
const missingHeight = (text: string | undefined) =>
  text === undefined || !text.trim() || Number(text) === 0;
/** Target individual points: mixed-height lines and gx:Tracks are no longer skipped. */
function altitudeTargets(doc: XmlDocument) {
  const namespaces = ns(doc),
    targets: AltitudeTarget[] = [],
    locations: [number, number][] = [];
  for (const node of elements(
    doc.find("//kml:LineString/kml:coordinates", namespaces),
  )) {
    const text = directText(node).trim();
    if (!text) continue;
    const tuples = text.split(/\s+/),
      missing: { index: number; location: [number, number] }[] = [];
    for (const [index, tuple] of tuples.entries()) {
      const parts = tuple.split(",");
      if (!missingHeight(parts[2])) continue;
      const location = coordinateLocation(parts, tuple);
      missing.push({ index, location });
      locations.push(location);
    }
    if (missing.length)
      targets.push({ kind: "coordinates", node, tuples, missing });
  }
  for (const node of elements(doc.find("//gx:coord", namespaces))) {
    const text = directText(node).trim();
    if (!text) continue;
    const tokens = text.split(/\s+/);
    if (!missingHeight(tokens[2])) continue;
    const location = coordinateLocation(tokens, text);
    targets.push({ kind: "coord", node, tokens, location });
    locations.push(location);
  }
  return { targets, locations };
}
export function executeEdit(
  bytes: Uint8Array,
  operation: EditOperation,
): EditResult {
  return withDocument(bytes, (doc) => {
    const namespaces = ns(doc);
    const output = (): EditResult => ({
      outputs: [{ xml: doc.toString({ encoding: "utf-8" }) }],
    });
    switch (operation.kind) {
      case "set-tag": {
        let nodes = elements(
          doc.find(
            '/kml:kml/kml:Document/kml:ExtendedData/kml:Data[@name="TrackTags"]/kml:value',
            namespaces,
          ),
        );
        if (!nodes.length) {
          if (!operation.create)
            throw new AppError("USER_INPUT", "KML 缺少 TrackTags 节点");
          const root = doc.get("/kml:kml/kml:Document", namespaces);
          if (!(root instanceof XmlElement))
            throw new AppError("USER_INPUT", "KML 缺少 Document 节点");
          let data = root.get("./kml:ExtendedData", namespaces);
          if (!(data instanceof XmlElement)) {
            const name = root.get("./kml:name", namespaces);
            data =
              name instanceof XmlElement
                ? name.appendElement("ExtendedData", root.namespacePrefix)
                : root.firstChild
                  ? root.firstChild.prependElement(
                      "ExtendedData",
                      root.namespacePrefix,
                    )
                  : root.addElement("ExtendedData", root.namespacePrefix);
          }
          const tag = (data as XmlElement).addElement(
            "Data",
            root.namespacePrefix,
          );
          tag.setAttr("name", "TrackTags");
          nodes = [tag.addElement("value", root.namespacePrefix)];
        }
        for (const node of nodes) replaceText(node, operation.tag);
        return output();
      }
      case "altitude-targets":
      case "altitude-apply": {
        const { targets, locations } = altitudeTargets(doc);
        if (operation.kind === "altitude-targets")
          return { outputs: [], locations };
        if (operation.values.length !== locations.length)
          throw new AppError("TOOL", "高程查询结果数量与请求不匹配");
        let i = 0;
        for (const target of targets) {
          if (target.kind === "coord") {
            const tokens = [...target.tokens];
            tokens[2] = String(operation.values[i++] ?? 0);
            replaceText(target.node, tokens.join(" "));
          } else {
            const tuples = [...target.tuples];
            for (const { index } of target.missing) {
              const parts = tuples[index]!.split(",");
              tuples[index] =
                `${parts[0]},${parts[1]},${operation.values[i++] ?? 0}`;
            }
            replaceText(target.node, tuples.join(" "));
          }
        }
        return targets.length
          ? { ...output(), count: i }
          : { outputs: [], count: 0 };
      }
    }
    throw new AppError("USER_INPUT", "不支持或已停用的 KML 操作");
  });
}

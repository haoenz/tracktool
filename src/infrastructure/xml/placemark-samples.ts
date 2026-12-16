import { randomUUID } from "node:crypto";
import { type XmlDocument, XmlElement, type XmlNode } from "libxml2-wasm";
import { AppError } from "../../domain/errors.js";
import { xmlText } from "../../domain/kml-edit.js";
import { DISPLAY_NS } from "./display-metadata.js";
import { namespaces } from "./document.js";

export type PlacemarkSamples = {
  data: string[];
  links: string[];
  warnings: string[];
};

export const placemarkGeometries =
  ".//gx:Track | .//kml:LineString | .//kml:Point | .//kml:Polygon | .//kml:Model[not(ancestor::gx:Track)] | .//kml:LinearRing";

export function sampleOwners(mark: XmlElement, renamed?: Map<string, string>) {
  const ns = { ...namespaces, kml: mark.doc.root.namespaceUri, tt: DISPLAY_NS };
  const geometries = mark
    .find(placemarkGeometries, ns)
    .filter((g) => g instanceof XmlElement);
  const owners = new Map<string, XmlElement | null>();
  for (const geometry of geometries) {
    // Display export assigns IDs before collecting samples. XPath reads the live attribute.
    const id = geometry.get("@id")?.content;
    if (id) owners.set(id, owners.has(id) ? null : geometry);
  }
  const bindings = new Map<string, string | null>();
  for (const link of mark.find("./kml:ExtendedData/tt:sampleSource", ns)) {
    if (!(link instanceof XmlElement)) continue;
    const data = link.attr("data")?.content,
      ref = link.attr("geometry")?.content;
    if (!data?.startsWith("#")) continue;
    const id = ref?.startsWith("#") ? ref.slice(1) : "";
    const owner = renamed?.get(id) ?? id;
    bindings.set(
      data,
      bindings.has(data) && bindings.get(data) !== owner ? null : owner,
    );
  }
  return {
    owners,
    singleGeometry: geometries.length === 1,
    resolve(schema: XmlElement) {
      const id = schema.attr("id")?.content;
      const ref = id ? bindings.get("#" + id) : undefined;
      if (ref === undefined && geometries.length === 1) return geometries[0];
      return ref ? owners.get(ref) : undefined;
    },
  };
}

/** Keep bound SchemaData and its links out of the shared Placemark shell.
 * The returned substitutions contain only strings and outlive the parsed document. */
export function partitionPlacemarkSamples(mark: XmlElement) {
  const ns = { ...namespaces, kml: mark.doc.root.namespaceUri, tt: DISPLAY_NS };
  const containers = mark.find(
    "./kml:ExtendedData[.//gx:SimpleArrayData or tt:sampleSource]",
    ns,
  );
  if (!containers.length) return;
  const { resolve, singleGeometry } = sampleOwners(mark);
  const substitutions: { marker: string; byOwner: Map<string, string[]> }[] =
    [];
  const lengths = new Map<string, number>();
  const schemaOwners = new Map<string, string>();
  function extract(nodes: XmlNode[], ownerOf: (node: XmlElement) => string) {
    const byOwner = new Map<string, string[]>();
    for (const node of nodes) {
      if (!(node instanceof XmlElement)) continue;
      const owner = ownerOf(node);
      if (singleGeometry) continue;
      if (!byOwner.size) {
        const marker = randomUUID();
        node.prependComment(marker);
        substitutions.push({ marker: `<!--${marker}-->`, byOwner });
      }
      const parts = byOwner.get(owner) ?? [];
      parts.push(node.canonicalizeToString({ withComments: true }));
      byOwner.set(owner, parts);
      node.remove();
    }
  }
  for (const container of containers) {
    if (
      !singleGeometry &&
      container.get(
        ".//gx:SimpleArrayData[not(parent::kml:SchemaData[parent::kml:ExtendedData[parent::kml:Placemark]])]",
        ns,
      )
    )
      throw new AppError(
        "USER_INPUT",
        "地标级逐点数据的位置不明确，不能安全拆分",
      );
    extract(
      container.find("./kml:SchemaData[gx:SimpleArrayData]", ns),
      (schema) => {
        const geometry = resolve(schema);
        if (!geometry || !["Track", "LineString"].includes(geometry.name))
          throw new AppError(
            "USER_INPUT",
            "地标级逐点数据无法唯一分配到轨迹段，不能安全拆分",
          );
        const owner = geometry.get("@id")?.content ?? "";
        for (const array of schema.find("./gx:SimpleArrayData", ns)) {
          const count = Number(array.eval("count(./gx:value)", ns));
          if (lengths.has(owner) && lengths.get(owner) !== count)
            throw new AppError(
              "USER_INPUT",
              "地标级逐点数组长度与轨迹点数不一致",
            );
          lengths.set(owner, count);
        }
        const id = schema.attr("id")?.content;
        if (id) {
          if (schemaOwners.has("#" + id))
            throw new AppError(
              "USER_INPUT",
              "地标级逐点数据的标识重复，不能安全拆分",
            );
          schemaOwners.set("#" + id, owner);
        }
        return owner;
      },
    );
  }
  for (const container of containers) {
    extract(container.find("./tt:sampleSource", ns), (link) => {
      const owner = schemaOwners.get(link.attr("data")?.content ?? "");
      if (!owner || link.attr("geometry")?.content !== "#" + owner)
        throw new AppError(
          "USER_INPUT",
          "地标级逐点数据引用缺失或不明确，不能安全拆分",
        );
      return owner;
    });
  }
  return (shell: string, owner: string, count: number) => {
    if (lengths.has(owner) && lengths.get(owner) !== count)
      throw new AppError("USER_INPUT", "地标级逐点数组长度与轨迹点数不一致");
    for (const { marker, byOwner } of substitutions)
      shell = shell.replace(marker, () => byOwner.get(owner)?.join("") ?? "");
    return shell;
  };
}

/** Resolve owners before hiding segments. Serialize after display IDs and schema URLs have been rewritten. */
export function collectPlacemarkSamples(
  doc: XmlDocument,
  pointCounts: Map<string, number>,
  renamed: Map<string, string>,
  output: PlacemarkSamples,
) {
  const ns = { ...namespaces, kml: doc.root.namespaceUri, tt: DISPLAY_NS };
  const groups: {
    geometry: string;
    schema: XmlElement;
    arrays: XmlElement[];
  }[] = [];
  for (const mark of doc.find(
    "//kml:Placemark[kml:ExtendedData/kml:SchemaData/gx:SimpleArrayData]",
    ns,
  )) {
    if (!(mark instanceof XmlElement)) continue;
    const { owners, resolve } = sampleOwners(mark, renamed);
    if (![...owners.keys()].some((id) => pointCounts.has(id))) continue;
    for (const schema of mark.find(
      "./kml:ExtendedData/kml:SchemaData[gx:SimpleArrayData]",
      ns,
    )) {
      if (!(schema instanceof XmlElement)) continue;
      const geometry = resolve(schema)?.get("@id")?.content;
      if (!geometry) {
        output.warnings.push(
          "地标含有无法确定所属轨迹段的逐点数据，已略过这些数据",
        );
        continue;
      }
      const count = pointCounts.get(geometry);
      if (count === undefined) continue;
      const arrays = schema
        .find("./gx:SimpleArrayData", ns)
        .filter((a): a is XmlElement => {
          if (!(a instanceof XmlElement)) return false;
          if (a.find("./gx:value", ns).length === count) return true;
          output.warnings.push(
            `逐点数据“${a.attr("name")?.content ?? ""}”与轨迹点数不符，已略过该字段`,
          );
          return false;
        });
      if (arrays.length) groups.push({ geometry, schema, arrays });
    }
  }
  return () => {
    for (const [i, { geometry, schema, arrays }] of groups.entries()) {
      const data = `samples-${geometry}-${i}`;
      const url = schema.attr("schemaUrl")?.content;
      const contents = arrays
        .map((a) => a.canonicalizeToString({ withComments: true }))
        .join("");
      // Keep standard KML SchemaData visible to readers and distinguish same-named fields on merged tracks.
      output.data.push(
        `<SchemaData id="${data}"${url ? ` schemaUrl="${xmlText(url)}"` : ""}>${contents}</SchemaData>`,
      );
      output.links.push(
        `<tt:sampleSource xmlns:tt="${DISPLAY_NS}" data="#${data}" geometry="#${geometry}"/>`,
      );
    }
  };
}

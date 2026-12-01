import { type XmlDocument, XmlElement } from "libxml2-wasm";
import { xmlText } from "../../domain/kml-edit.js";
import { DISPLAY_NS } from "./display-metadata.js";
import { namespaces } from "./document.js";

export type PlacemarkSamples = {
  data: string[];
  links: string[];
  warnings: string[];
};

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
    const geometries = mark.find(
      ".//gx:Track | .//kml:LineString | .//kml:Point | .//kml:Polygon | .//kml:Model[not(ancestor::gx:Track)] | .//kml:LinearRing",
      ns,
    );
    const owners = new Set(
      geometries.flatMap((g) =>
        g.find("@id").map((attribute) => attribute.content),
      ),
    );
    if (![...owners].some((id) => pointCounts.has(id))) continue;
    const bindings = new Map<string, string | null>();
    for (const link of mark.find("./kml:ExtendedData/tt:sampleSource", ns)) {
      if (!(link instanceof XmlElement)) continue;
      const data = link.attr("data")?.content,
        ref = link.attr("geometry")?.content;
      if (data?.startsWith("#") && ref?.startsWith("#")) {
        const id = ref.slice(1);
        const source = data.slice(1),
          owner = renamed.get(id) ?? id;
        bindings.set(
          source,
          bindings.has(source) && bindings.get(source) !== owner ? null : owner,
        );
      }
    }
    for (const schema of mark.find(
      "./kml:ExtendedData/kml:SchemaData[gx:SimpleArrayData]",
      ns,
    )) {
      if (!(schema instanceof XmlElement)) continue;
      const binding = bindings.get(schema.attr("id")?.content ?? "");
      const geometry =
        binding === undefined && geometries.length === 1
          ? owners.values().next().value
          : binding;
      if (!geometry || !owners.has(geometry)) {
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

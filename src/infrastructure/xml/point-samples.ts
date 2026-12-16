import { XmlElement, type XmlNode } from "libxml2-wasm";
import { AppError } from "../../domain/errors.js";
import { namespaces } from "./document.js";
import { sampleOwners } from "./placemark-samples.js";

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const name = "GxTrackExtendedData";
const fail = (message: string): never => {
  throw new AppError("USER_INPUT", message);
};

function checkCount(label: string, expected: number, actual: number) {
  if (actual !== expected)
    fail(`${label}有 ${actual} 条，轨迹点有 ${expected} 个，数量不一致`);
}

/** Keep the lexical form of both numbers and any additional vendor fields. */
export function twoBuluSamples(
  node: XmlElement,
  count: number,
  kml: string,
  label: string,
) {
  const ns = { ...namespaces, kml };
  const fields = node.find(
    `./kml:ExtendedData/kml:Data[@name='${name}'] | ./gx:ExtendedData/kml:Data[@name='${name}']`,
    ns,
  );
  if (!fields.length) return;
  const prefix = `${label}的两步路扩展记录`;
  if (fields.length !== 1) fail(`${prefix}重复`);
  const values = fields[0]!.find("./kml:value", ns);
  const value = values[0];
  if (values.length !== 1 || !(value instanceof XmlElement) || value.get("./*"))
    return fail(`${prefix}需要唯一的文本值`);
  const text = value.content.trim();
  const suffix = text.endsWith(";") ? ";" : "";
  const rows = text
    ? text
        .slice(0, text.length - suffix.length)
        .split(";")
        .map((row) => row.trim())
    : [];
  checkCount(prefix, count, rows.length);
  for (const [i, row] of rows.entries()) {
    const pair = row.split(",", 2).map((s) => s.trim());
    if (
      pair.length !== 2 ||
      pair.some((s) => !decimal.test(s) || !Number.isFinite(Number(s))) ||
      Number(pair[0]) < 0
    )
      fail(`${prefix}第 ${i + 1} 条格式或数值无效`);
  }
  return { value, rows, suffix };
}

/** Imported versions already passed the strict check. A malformed historical column is unusable as a whole. */
export function recordedSpeeds(
  node: XmlElement,
  count: number,
  kml: string,
  checked?: PointSamples,
) {
  let rows: string[] | undefined;
  if (checked) rows = checked.columns.find((c) => c.field === name)?.rows;
  else {
    try {
      rows = twoBuluSamples(node, count, kml, "当前段")?.rows;
    } catch (error) {
      if (error instanceof AppError && error.code === "USER_INPUT") return;
      throw error;
    }
  }
  if (!rows) return;
  const speeds = Float64Array.from(
    rows,
    (row) => Number(row.slice(0, row.indexOf(","))) * 3.6,
  );
  return speeds.every(Number.isFinite) ? speeds : undefined;
}

export type PointSamples = {
  count: number;
  columns: { field: string; rows: string[] }[];
};

/** Resolve Placemark arrays once, before traversing its (possibly many) geometries. */
export function markArrays(mark: XmlElement) {
  const ns = { ...namespaces, kml: mark.doc.root.namespaceUri };
  if (
    mark.get(
      "./kml:ExtendedData//gx:SimpleArrayData[not(parent::kml:SchemaData[parent::kml:ExtendedData[parent::kml:Placemark]])]",
      ns,
    )
  )
    fail("地标级逐点数据的位置不明确");
  const schemas = mark.find(
    "./kml:ExtendedData/kml:SchemaData[gx:SimpleArrayData]",
    ns,
  );
  if (!schemas.length) return;
  const { resolve } = sampleOwners(mark);
  const arrays = new Map<string, XmlNode[]>();
  for (const schema of schemas) {
    if (!(schema instanceof XmlElement)) continue;
    const owner = resolve(schema);
    if (!owner || !["Track", "LineString"].includes(owner.name))
      return fail("地标级逐点数据无法唯一分配到轨迹段");
    const id = owner.attr("id")?.content ?? "";
    const list = arrays.get(id) ?? [];
    list.push(...schema.find("./gx:SimpleArrayData", ns));
    arrays.set(id, list);
  }
  return arrays;
}

export function segmentSamples(
  node: XmlElement,
  count: number,
  ordinal: number,
  times: XmlNode[],
  attached: XmlNode[] = [],
): PointSamples {
  const ns = { ...namespaces, kml: node.doc.root.namespaceUri };
  const label = `第 ${ordinal + 1} 段`;
  const columns: PointSamples["columns"] = [];
  const add = (field: string, values: XmlNode[]) => {
    checkCount(label + "的" + field, count, values.length);
    columns.push({ field, rows: values.map((v) => v.content) });
  };
  if (times.length) {
    add("时间戳", times);
    const missing = times.findIndex((t) => !t.content.trim());
    if (missing >= 0) fail(`${label}第 ${missing + 1} 个时间戳为空`);
  }
  const angles = node.find("./gx:angles", ns);
  if (angles.length) add("方向记录", angles);
  const extension = twoBuluSamples(node, count, ns.kml, label);
  if (extension) columns.push({ field: name, rows: extension.rows });
  for (const array of [
    ...node.find(".//gx:SimpleArrayData", ns),
    ...attached,
  ]) {
    add(
      `逐点数组“${array.get("@name")?.content ?? ""}”`,
      array.find("./gx:value", ns),
    );
  }
  return { count, columns };
}

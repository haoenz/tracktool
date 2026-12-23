import { XmlElement } from "libxml2-wasm";
import { AppError } from "../../../domain/errors.js";
import type {
  SegmentEditResult,
  SegmentInput,
  SegmentLineage,
} from "../../../domain/segment-edit.js";
import type { SegmentManifest } from "../../../domain/track-version.js";
import { MAX_KML_BYTES, MAX_POINTS } from "../../../domain/trackdata.js";
import { kmlRoot } from "../../../domain/kml-edit.js";
import { stableId } from "../../archive/identity.js";
import { withDocument, namespaces } from "../document.js";
import { buildManifest } from "../manifest.js";
import { displayMetadata, stripDisplay } from "../display-metadata.js";
import { partitionPlacemarkSamples } from "../placemark-samples.js";
import {
  elements,
  ns,
  fail,
  bytes,
  canonical,
  token,
  replaceText,
} from "./document.js";
import { lineage, validateInput, finish, initialChanges } from "./result.js";

type Selection = { version_id: string; segment_id: string };
type Fragment = { segment: SegmentManifest; xml: () => string };

/** Keep the static XML between sibling features once. Each segment reuses its ancestor shells. */
function indexFragments(input: SegmentInput, selected: ReadonlySet<string>) {
  return withDocument(input.raw, (doc) => {
    const id = (i: number) => input.segments[i]?.segment_id ?? "missing";
    let manifest = buildManifest(doc, id);
    validateInput(input, manifest);
    const groups = displayMetadata(doc);
    if (groups.length) {
      stripDisplay(doc, groups);
      manifest = buildManifest(doc, id);
      if (
        manifest.status !== "ready" ||
        manifest.segments.length !== input.segments.length
      )
        fail("Cannot edit display KML");
    }
    const byLocation = new Map(
      manifest.segments.map((s) => [
        s.locator.join("/"),
        input.segments[s.ordinal]!,
      ]),
    );
    const branches = new Map<string, boolean>();
    for (const s of manifest.segments) {
      const keep = selected.has(s.segment_id);
      let location = "";
      for (const index of s.locator) {
        location = location ? location + "/" + index : String(index);
        branches.set(location, keep || branches.get(location) === true);
      }
    }
    const fragments = new Map<string, Fragment>();
    const namespace = ns(doc);
    const discardFeatures =
      "descendant-or-self::kml:Placemark | descendant-or-self::kml:Folder | descendant-or-self::gx:MultiTrack | descendant-or-self::kml:MultiGeometry";
    function visit(
      node: XmlElement,
      location: string,
      wrap: (xml: string, owner: string, count: number) => string,
    ) {
      const segment = byLocation.get(location);
      if (segment) {
        const geometry = canonical(node),
          owner = node.attr("id")?.content ?? "";
        fragments.set(segment.segment_id, {
          segment,
          xml: () => wrap(geometry, owner, segment.point_count),
        });
        return;
      }
      const samples =
        node.name === "Placemark" && node.namespaceUri === namespace.kml
          ? partitionPlacemarkSamples(node)
          : undefined;
      const mark = token();
      let shell = "";
      const offsets: number[] = [];
      for (const [i, child] of elements(node.find("./*")).entries()) {
        const key = location ? location + "/" + i : String(i);
        const selected = branches.get(key);
        if (selected === false) {
          child.remove();
        } else if (selected) {
          const slot = offsets.length;
          offsets.push(0);
          visit(child, key, (xml, owner, count) => {
            const fragment =
              shell.slice(0, offsets[slot]) + xml + shell.slice(offsets[slot]);
            return wrap(
              samples ? samples(fragment, owner, count) : fragment,
              owner,
              count,
            );
          });
          child.prependComment(mark);
          child.remove();
        } else {
          for (const unused of child.find(discardFeatures, namespace).reverse())
            unused.remove();
        }
      }
      const parts = canonical(node).split(`<!--${mark}-->`);
      shell = parts.join("");
      let offset = 0;
      for (let i = 0; i < offsets.length; i++) {
        offset += parts[i]!.length;
        offsets[i] = offset;
      }
    }
    visit(doc.root, "", (xml) => xml);
    return fragments;
  });
}

/** Isolate XML IDs and local references in each retained source feature. */
function rewriteFeature(
  root: XmlElement,
  prefix: string,
  namespace: ReturnType<typeof ns>,
) {
  const descendants = [root, ...elements(root.find(".//*"))];
  const mapping = new Map<string, string>();
  for (const element of descendants) {
    const id = element.attr("id")?.content;
    if (id) {
      if (mapping.has(id)) fail("Duplicate XML IDs in composition source");
      mapping.set(id, `${prefix}-${id}`);
    }
  }
  for (const element of descendants) {
    for (const attr of element.attrs) {
      const value = attr.content;
      if (attr.name === "id" && mapping.has(value))
        attr.content = mapping.get(value)!;
      else if (attr.name === "targetId" && mapping.has(value))
        attr.content = mapping.get(value)!;
      else if (value.startsWith("#") && mapping.has(value.slice(1)))
        attr.content = "#" + mapping.get(value.slice(1))!;
    }
    if (
      element.namespaceUri === namespace.kml &&
      ["styleUrl", "href"].includes(element.name)
    ) {
      const value = element.content.trim();
      if (value.startsWith("#") && mapping.has(value.slice(1)))
        replaceText(element, "#" + mapping.get(value.slice(1))!);
    }
  }
  const schemas = elements(root.find(".//kml:Schema", namespace)).map(
    (schema) => {
      const xml = canonical(schema);
      schema.remove();
      return xml;
    },
  );
  const featureRoot = elements(
    root.find("./kml:Document | ./kml:Folder | ./kml:Placemark", namespace),
  )[0];
  if (!featureRoot)
    throw new AppError("USER_INPUT", "Composition source has no root feature");
  let feature = canonical(featureRoot);
  if (
    featureRoot.name === "Document" &&
    featureRoot.namespaceUri === namespace.kml
  ) {
    const name = featureRoot.namespacePrefix
      ? `${featureRoot.namespacePrefix}:`
      : "";
    feature = feature
      .replace(`<${name}Document`, `<${name}Folder`)
      .replace(new RegExp(`</${name}Document>$`), `</${name}Folder>`);
  }
  return { feature, schemas };
}
export function composeGroups(
  input: SegmentInput,
  additional: SegmentInput[],
  groups: { segments: Selection[]; seed: string }[],
): SegmentEditResult[] {
  const inputs = [input, ...additional];
  if (inputs.reduce((n, s) => n + s.raw.length, 0) > MAX_KML_BYTES)
    fail("Composition inputs exceed 128 MiB");
  if (new Set(inputs.map((s) => s.version_id)).size !== inputs.length)
    fail("Duplicate composition source version");
  const selections = Map.groupBy(
    groups.flatMap((g) => g.segments),
    (s) => s.version_id,
  );
  const lookup = new Map(
    inputs.map((input) => [
      input.version_id,
      {
        input,
        fragments: indexFragments(
          input,
          new Set(selections.get(input.version_id)?.map((s) => s.segment_id)),
        ),
      },
    ]),
  );
  let totalBytes = 0;
  return groups.map((op) => {
    const { seed } = op;
    const changes = initialChanges(input);
    const outputIds = new Set<string>();
    const chosen = new Set<string>(),
      outIds: string[] = [],
      outKinds: SegmentManifest["source_kind"][] = [],
      outSources: SegmentLineage[] = [],
      fragments: string[] = [];
    let outputBytes = 0,
      selectedPoints = 0;
    op.segments.forEach((selection, i) => {
      const source = lookup.get(selection.version_id),
        s = source?.fragments.get(selection.segment_id)?.segment;
      if (!source || !s) fail("Unknown composition source segment");
      const key = JSON.stringify([selection.version_id, selection.segment_id]);
      if (chosen.has(key)) fail("Duplicate composition source segment");
      chosen.add(key);
      const selected = s!;
      selectedPoints += selected.point_count;
      if (selectedPoints > MAX_POINTS) fail("Composition exceeds point limit");
      const id = outputIds.has(selected.segment_id)
        ? stableId(`${seed}:compose:${i}`)
        : selected.segment_id;
      outIds.push(id);
      outputIds.add(id);
      outKinds.push(selected.source_kind);
      outSources.push(...lineage(source!.input, selected, i));
      const fragment = source!.fragments.get(selected.segment_id)!.xml();
      fragments.push(fragment);
      outputBytes += Buffer.byteLength(fragment);
      if (outputBytes > MAX_KML_BYTES) fail("Composition exceeds 128 MiB");
      if (selection.version_id !== input.version_id)
        changes.added_points += selected.point_count;
    });
    // Rewrite all selected features in a single document with an independent ID scope per fragment.
    const raw = withDocument(
      bytes("<sources>" + fragments.join("") + "</sources>"),
      (doc) => {
        const schemas: string[] = [],
          features: string[] = [];
        for (const [i, root] of elements(doc.root.find("./*")).entries()) {
          const part = rewriteFeature(
            root,
            `tt${stableId(`${seed}:xml:${i}`).replaceAll("-", "")}`,
            { ...namespaces, kml: root.namespaceUri || namespaces.kml },
          );
          schemas.push(...part.schemas);
          features.push(part.feature);
        }
        return bytes(
          kmlRoot(
            `<Document>${schemas.join("")}${features.join("")}</Document>`,
          ),
        );
      },
    );
    totalBytes += raw.length;
    if (totalBytes > MAX_KML_BYTES) fail("预览产物总量超过 128 MiB");
    for (const s of input.segments)
      if (!chosen.has(JSON.stringify([input.version_id, s.segment_id]))) {
        changes.removed_points += s.point_count;
        changes.removed_ranges.push({
          segment_id: s.segment_id,
          start: 0,
          end: s.point_count,
        });
      }
    changes.removed_gaps = [...input.settings.gaps];
    changes.warnings.push(
      "Composition uses the explicitly selected segment order and fresh presentation settings; source defaults are not inferred",
    );
    return finish(
      raw,
      outIds,
      outKinds,
      {
        schema: 1,
        order: outIds,
        ignored: [],
        gaps: [],
      },
      outSources,
      changes,
    );
  });
}

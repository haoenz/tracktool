import { AppError, checkCancelled } from "../../domain/errors.js";
import { bindSegments } from "../../domain/presentation.js";
import {
  EditApplySchema,
  EditRequestSchema,
  type AltitudePreview,
  type EditApply,
  type EditPreview,
  type EditRequest,
} from "../../shared/track-edit.js";
import type { TaskLease } from "../../services/work-ports.js";
import { editReceipt } from "./edit-receipt.js";
import { XmlWorkers } from "../xml/client.js";
import { readTransaction } from "./database.js";
import { inputGeometry, versionInput } from "./track-reader.js";
import {
  VersionStore,
  type PublishRequest,
  type PublishResult,
} from "./versions.js";
import { type Manifest, type Transform, fail } from "./previews/model.js";
import { preparePreview } from "./previews/prepare.js";
import { PreviewStore } from "./previews/store.js";

export { EditError } from "./edit-receipt.js";

export class EditPreviews {
  private readonly store: PreviewStore;
  // Keep preview tasks independent of interactive track reads. Threads start on first use.
  private readonly xml = new XmlWorkers(2, 8);
  constructor(
    readonly file: string,
    private readonly now = () => Date.now(),
    readonly = false,
  ) {
    this.store = new PreviewStore(file, now, readonly);
  }
  close() {
    this.store.close();
    return this.xml.close();
  }
  async create(
    file: string,
    id: string,
    input: EditRequest,
    signal?: AbortSignal,
    transform?: Transform,
  ): Promise<EditPreview> {
    const request = EditRequestSchema.parse(input);

    if (this.store.hasRequest(id, request)) return this.get(file, id);
    const { manifest, artifacts } = await preparePreview(
      file,
      id,
      request,
      this.now,
      this.xml,
      signal,
      transform,
    );
    return this.summary(manifest, this.store.save(manifest, artifacts));
  }
  private summary(m: Manifest, sha: string): EditPreview {
    const { publish, objects, request, algorithm_version, ...summary } = m;
    void publish;
    void objects;
    void request;
    void algorithm_version;
    return { ...summary, preview_sha256: sha };
  }
  get(file: string, id: string) {
    const { m, sha } = this.store.read(file, id);
    return this.summary(m, sha);
  }
  raw(file: string, id: string, index: number) {
    const { m } = this.store.read(file, id);
    return this.store.object(id, index, m);
  }
  async geometry(
    file: string,
    id: string,
    index: number,
    signal?: AbortSignal,
    before = false,
  ) {
    const { m } = this.store.read(file, id),
      out = m.outputs[index];
    if (before) {
      const e = m.before[Math.min(index, m.before.length - 1)];
      if (!e) throw new AppError("USER_INPUT", "输入不存在");
      const input = readTransaction(file, (db) =>
        versionInput(db, e.entry_id, e.version_id, e.presentation_id),
      );
      return inputGeometry(this.xml, input, signal);
    }
    if (!out) throw new AppError("USER_INPUT", "输出不存在");
    return inputGeometry(
      this.xml,
      {
        version_id: id,
        raw: this.store.object(id, index, m),
        segments: out.segments,
        settings: out.settings,
      },
      signal,
    );
  }
  /** Only points that lacked height before the preview are part of the result. */
  async altitude(
    file: string,
    id: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<AltitudePreview> {
    const { m } = this.store.read(file, id),
      out = m.outputs[index];
    if (m.operation.kind !== "fill_altitude")
      throw new AppError("USER_INPUT", "该预览不是填充高程操作");
    if (!out) throw new AppError("USER_INPUT", "输出不存在");
    const entry = m.before[Math.min(index, m.before.length - 1)];
    if (!entry) throw new AppError("USER_INPUT", "输入不存在");
    const input = readTransaction(file, (db) =>
      versionInput(db, entry.entry_id, entry.version_id, entry.presentation_id),
    );

    const before = (
      await this.xml.run(
        input.raw,
        { kind: "tracks", source: "altitude-result" },
        signal,
      )
    ).tracks!;
    const after = (
      await this.xml.run(
        this.store.object(id, index, m),
        { kind: "tracks", source: "altitude-result" },
        signal,
      )
    ).tracks!;
    const source = bindSegments(before, input.segments),
      result = bindSegments(after, out.segments),
      points: AltitudePreview["points"] = [],
      segments: AltitudePreview["segments"] = [];
    for (const [ordinal, segment] of source.entries()) {
      const updated = result[ordinal];
      if (!updated || updated.longitude.length !== segment.longitude.length)
        throw new AppError("USER_INPUT", "查询结果与来源片段不一致");
      let missing = 0,
        filled = 0;
      for (let i = 0; i < segment.longitude.length; i++) {
        const original = segment.altitude?.[i];
        if (
          original !== undefined &&
          Number.isFinite(original) &&
          original !== 0
        )
          continue;
        const value = updated.altitude?.[i];
        const altitude =
          value !== undefined && Number.isFinite(value) && value !== 0
            ? value
            : null;
        missing++;
        if (altitude !== null) filled++;
        points.push({
          segment_id: segment.segment_id,
          segment_ordinal: ordinal,
          index: i,
          longitude: segment.longitude[i]!,
          latitude: segment.latitude[i]!,
          altitude,
        });
      }
      if (missing)
        segments.push({
          segment_id: segment.segment_id,
          segment_ordinal: ordinal,
          points: segment.longitude.length,
          missing,
          filled,
          whole: missing === segment.longitude.length,
        });
    }
    return { segments, points };
  }
  apply(
    file: string,
    input: EditApply,
    signal?: AbortSignal,
    lease?: TaskLease,
  ): PublishResult {
    const request = EditApplySchema.parse(input);
    checkCancelled(signal);
    const prior = readTransaction(file, (db) => editReceipt(db, request));
    if (prior) return prior;
    const { m } = this.store.read(
      file,
      request.preview_id,
      request.preview_sha256,
    );
    if (m.archive_id !== request.archive_id)
      fail("SOURCE_CHANGED", "预览不属于该轨迹库");
    if (m.request.operation.kind === "compose")
      throw new AppError("USER_INPUT", "不支持组合已有片段");
    // Check every object, including presentation-only previews and group restores.
    const objects = m.objects.map((_, i) =>
      this.store.object(request.preview_id, i, m),
    );
    const context = {
      preview_id: request.preview_id,
      preview_sha256: request.preview_sha256,
    };
    // Check ownership inside the archive write transaction, after any wait for a competing writer.

    const checkOwner = lease && (() => this.store.requireOwner(lease));
    checkCancelled(signal);
    try {
      if (m.request.operation.kind === "restore_group")
        return new VersionStore(file).restore(
          request.archive_id,
          m.request.operation.operation_id,
          request.request_key,
          m.request.operation.expected,
          context,
          checkOwner,
        );
      if (!m.publish) throw new Error("缺少已准备的请求");
      const prepared: PublishRequest = {
        ...m.publish,
        request_key: request.request_key,
        params: { ...m.publish.params, ...context },
        outputs: m.publish.outputs.map((o) => {
          if (o.kind !== "version") return o;
          const { object, ...rest } = o;
          return { ...rest, raw: objects[object]! };
        }),
      };
      return new VersionStore(file).publish(prepared, checkOwner);
    } catch (error) {
      if (error instanceof AppError && error.code === "USER_INPUT")
        fail("SOURCE_CHANGED", error.message);
      throw error;
    }
  }
}

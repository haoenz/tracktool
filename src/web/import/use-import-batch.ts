import { useEffect, useRef, useState } from "react";
import { message } from "../lib/error-message.js";
import { useWorkspace } from "../app/workspace.js";
import type { WorkTask } from "../../shared/work.js";
import {
  type Row,
  completed,
  validateFile,
  summarizeImport,
} from "./import-rows.js";
import {
  uploadId,
  cleanup,
  createImportTransport,
} from "./import-transport.js";
import {
  type ImportPlan,
  previewImport,
  applyImport,
  results,
  updatePreview,
} from "./import-plan.js";

export function useImportBatch() {
  const workspace = useWorkspace();
  const [rows, setRows] = useState<Row[]>([]);
  const current = useRef<Row[]>([]);
  const [running, setRunning] = useState(false);
  const [taskProgress, setTaskProgress] = useState<WorkTask["progress"]>();
  const [showCancel, setShowCancel] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState("");
  const batch = useRef<ImportPlan | undefined>(undefined);
  const busy = useRef(false);
  const stop = useRef(false);
  const mounted = useRef(true);
  const input = useRef<HTMLInputElement>(null);
  const xhr = useRef<XMLHttpRequest | undefined>(undefined);
  const checking = running && !batch.current?.applying;
  useEffect(() => {
    if (!checking) return;
    const timer = window.setTimeout(() => setShowCancel(true), 1000);
    return () => window.clearTimeout(timer);
  }, [checking]);
  function publish() {
    if (mounted.current) setRows(current.current.map((row) => ({ ...row })));
  }
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      stop.current = true;
      xhr.current?.abort();
      if (!busy.current)
        for (const row of current.current) {
          if (!batch.current?.applying) void cleanup(row);
        }
    };
  }, []);
  const unresolved = rows.some((row) => !completed(row));
  useEffect(() => {
    if (!unresolved) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unresolved]);

  const { settle, send } = createImportTransport({
    stopped: () => stop.current,
    progress: (value) => {
      if (mounted.current) setTaskProgress(value);
    },
    publish,
    trackRequest: (request) => {
      xhr.current = request;
    },
  });
  function cancelCheck() {
    stop.current = true;
    xhr.current?.abort();
    setStopping(true);
  }
  function finishRun() {
    xhr.current = undefined;
    busy.current = false;
    publish();
    if (mounted.current) {
      setRunning(false);
      setShowCancel(false);
      setStopping(false);
    } else if (!batch.current?.applying) {
      for (const row of current.current) void cleanup(row);
    }
  }
  function fail(row: Row, error: unknown) {
    row.stage = stop.current ? "cancelled" : "error";
    row.error = stop.current
      ? undefined
      : message(error)
          .split(row.path ?? "\u0000")
          .join(row.file.name);
  }
  async function check(changed: string[] = []) {
    if (busy.current || batch.current?.applying) return;
    setTaskProgress(undefined);
    batch.current = undefined;
    const pending = current.current.filter((row) => !completed(row));
    if (!pending.length) {
      publish();
      return;
    }
    if (pending.length > 500) {
      setError("一次最多检查 500 个文件，请移除多余文件。");
      publish();
      return;
    }
    busy.current = true;
    stop.current = false;
    setRunning(true);
    setStopping(false);
    setError("");
    const uploaded: Row[] = [];
    for (const row of pending) {
      if (changed.includes(row.id) || !row.path) {
        row.stage = "queued";
        row.error = undefined;
      }
    }
    publish();
    try {
      for (const row of pending) {
        if (stop.current) break;
        try {
          validateFile(row);
          const reuse =
            row.path && (row.reusableUntil ?? 0) > Date.now() + 1000;
          if (!reuse) {
            row.path = (await send(row)).files[0];
            row.reusableUntil = Date.now() + 14 * 60_000;
          }
          if (!row.path) throw new Error("上传失败，请重试。");
          uploaded.push(row);
          if (!reuse || changed.includes(row.id)) row.stage = "reading";
        } catch (error) {
          fail(row, error);
        }
        publish();
      }
      if (!stop.current && uploaded.length) {
        const plan = await settle(
          await previewImport(workspace.archive, uploaded),
          true,
        );
        for (const row of uploaded) {
          const problem = updatePreview(row, plan, stop.current);
          if (problem !== undefined) fail(row, problem);
        }
        if (
          !stop.current &&
          plan.status === "succeeded" &&
          !plan.uploadsCleaned &&
          pending.every((row) => ["ready", "duplicate"].includes(row.stage))
        ) {
          if (pending.every((row) => row.stage === "duplicate")) {
            for (const row of pending) row.finished = true;
          } else {
            batch.current = { rows: pending, planId: plan.id, applying: false };
          }
        }
      }
    } catch (error) {
      for (const row of uploaded) {
        row.reusableUntil = 0;
        fail(row, error);
      }
    } finally {
      if (!batch.current) {
        for (const row of pending) {
          if (stop.current && !completed(row)) row.stage = "cancelled";
          if (stop.current || completed(row)) await cleanup(row);
        }
      }
      finishRun();
    }
  }
  async function confirmImport() {
    const confirmed = batch.current;
    if (busy.current || !confirmed) return;
    busy.current = true;
    stop.current = false;
    setRunning(true);
    setError("");
    for (const row of confirmed.rows) row.stage = "saving";
    setTaskProgress(undefined);
    publish();
    confirmed.applying = true;
    try {
      const applied = await applyImport(confirmed);
      const done = await settle(applied, false);
      confirmed.applying = false;
      if (done.status !== "succeeded")
        throw new Error(
          done.error?.message ?? "保存失败，请重新检查后再导入。",
        );
      for (const row of confirmed.rows) {
        const result = results(done).find((item) => item.path === row.path);
        row.result = result ?? row.result;
        row.stage = row.result?.status === "duplicate" ? "duplicate" : "done";
        row.finished = true;
      }
      void workspace.refresh(workspace.archive, { quiet: true }).catch(() => {
        /* Import is committed; a refresh can retry independently. */
      });
    } catch (error) {
      for (const row of confirmed.rows) {
        if (confirmed.applying) {
          row.stage = "uncertain";
          row.error = "暂时无法确认导入结果，请查询结果后继续。";
        } else {
          fail(row, error);
        }
      }
    } finally {
      if (!confirmed.applying) {
        batch.current = undefined;
        for (const row of confirmed.rows) await cleanup(row);
      }
      finishRun();
    }
  }
  function choose(files: FileList | null) {
    if (!files?.length || busy.current || batch.current?.applying) return;
    try {
      const added = Array.from(files).map((file): Row => ({
        id: uploadId(),
        file,
        name: file.name,
        stage: "queued",
        progress: 0,
      }));
      current.current = [
        ...current.current.filter((row) => !completed(row)),
        ...added,
      ];
      publish();
      void check(added.map((row) => row.id));
    } catch (error) {
      setError(`无法准备上传：${message(error)}`);
    } finally {
      if (input.current) input.current.value = "";
    }
  }
  function change(id: string, patch: Partial<Row>) {
    const row = current.current.find((row) => row.id === id);
    if (!row || busy.current || batch.current?.applying) return;
    Object.assign(row, patch);
    void check([id]);
  }
  function remove(id: string) {
    if (busy.current || batch.current?.applying) return;
    const row = current.current.find((row) => row.id === id);
    if (!row || row.stage === "uncertain") return;
    void cleanup(row);
    current.current = current.current.filter((row) => row.id !== id);
    publish();
    void check();
  }

  const applying = batch.current?.applying ?? false;
  return {
    rows,
    input,
    running,
    checking,
    stopping,
    showCancel,
    unresolved,
    error,
    applying,
    hasPlan: !!batch.current,
    check,
    choose,
    remove,
    change,
    cancelCheck,
    confirmImport,
    ...summarizeImport(rows, running, applying, taskProgress),
  };
}
export type ImportBatch = ReturnType<typeof useImportBatch>;

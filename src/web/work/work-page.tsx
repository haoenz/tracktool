import type { OverviewStatus } from "../../shared/overview.js";
import type { SelectedTrack } from "../../shared/map.js";
import { downloadBlob } from "../lib/download.js";
import { useLocalExport } from "../export/local-export.js";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { TRACK_KINDS } from "../../shared/track-style.js";
import type { WorkRequest } from "../../shared/work.js";
import {
  downloadWorkFiles,
  requestWorkTask,
  waitForWorkTask,
} from "../api/api.js";
import { Alert } from "../components/controls/alert.js";
import { PrepareExport } from "../export/prepare-export.js";
import { ExportOptions } from "../export/export-panel.js";
import { ImportPanel } from "../import/import-panel.js";
import { useWorkspace } from "../app/workspace.js";
import "./work.css";

export type ArchiveAction =
  "archive:push" | "archive:backup" | "archive:rebuild";

type ExportScope = {
  entries?: string[];
  overview?: OverviewStatus;
  onPreview?: (tracks?: SelectedTrack[]) => void;
};
export function ArchiveWorkPage({
  fixedOperation,
  ...scope
}: ExportScope & { fixedOperation: ArchiveAction }) {
  if (fixedOperation === "archive:push") return <ImportPanel />;
  return <ArchiveExport operation={fixedOperation} {...scope} />;
}

function ArchiveExport({
  operation,
  entries,
  overview,
  onPreview,
}: ExportScope & { operation: "archive:backup" | "archive:rebuild" }) {
  const { archive } = useWorkspace();
  const queryClient = useQueryClient();
  const [options, setOptions] = useState<WorkRequest["options"]>(
    operation === "archive:backup"
      ? { format: "zip-deflate", compression: "extreme" }
      : {
          collection: {
            singlePlacemark: false,
            categories: [...TRACK_KINDS],
            ...(entries && { omitEmptyCategories: true }),
          },
        },
  );
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const interruptedDownload = useRef<string | undefined>(undefined);
  const local = useLocalExport(overview, options.collection, entries);
  const canExport = !!archive && options.collection?.categories.length !== 0;

  async function prepareFiles() {
    // Receipts let a retry skip files already received from a multi-file export.
    const id = interruptedDownload.current;
    if (id) {
      interruptedDownload.current = undefined;
      const previous = await requestWorkTask(`/api/work/tasks/${id}`);
      if (!previous.exportsCleaned) return previous;
    }
    const task = await requestWorkTask("/api/work/preview", {
      operation,
      archive,
      inputs: [],
      options: { ...options, ...(entries ? { entries } : {}) },
    });
    await waitForWorkTask(task.id);
    const applied = await requestWorkTask(
      `/api/work/tasks/${task.id}/apply`,
      {},
    );
    return waitForWorkTask(applied.id);
  }

  async function exportTracks() {
    setBusy(true);
    setError("");
    void queryClient.cancelQueries({
      queryKey: options.collection
        ? ["collection-sizes", archive]
        : ["prepare-export"],
    });
    try {
      if (local.data && !interruptedDownload.current) {
        for (const file of local.data.files) downloadBlob(file.blob, file.name);
        return;
      }
      const completed = await prepareFiles();
      interruptedDownload.current = completed.id;
      await downloadWorkFiles(completed);
      interruptedDownload.current = undefined;
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }
  return (
    <ExportOptions
      entries={entries}
      options={options}
      onOptionsChange={(value) => {
        interruptedDownload.current = undefined;
        setError("");
        setOptions((old) => ({ ...old, ...value }));
      }}
      zip={operation === "archive:backup"}
      busy={busy}
      disabled={!canExport || local.pending}
      local={local}
      onPreview={onPreview}
      onExport={() => void exportTracks()}
    >
      {options.format && options.compression && (
        <PrepareExport
          entries={entries}
          encoding={{
            format: options.format,
            compression: options.compression,
          }}
        />
      )}
      {error && <Alert type="error" title={error} />}
    </ExportOptions>
  );
}

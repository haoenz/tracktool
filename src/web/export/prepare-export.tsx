import { useQuery } from "@tanstack/react-query";
import type { ExportPreparation } from "../../shared/collection-export.js";
import { api } from "../api/api.js";
import { useExportCacheSettings } from "../settings/export-cache-settings.js";
import { useWorkspace } from "../app/workspace.js";

export function PrepareExport(selection: ExportPreparation) {
  const { archive } = useWorkspace();
  const settings = useExportCacheSettings();
  useQuery({
    queryKey: ["prepare-export", archive, selection],
    enabled: !!archive && settings.data?.enabled === true,
    queryFn: async ({ signal }) => {
      // A fast switch to KML or PNG should not start an archive-wide pass.
      await new Promise((resolve) => setTimeout(resolve, 180));
      signal.throwIfAborted();
      return api("/api/work/prepare-export", selection, signal);
    },
    retry: false,
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
  });
  return null;
}

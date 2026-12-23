import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import {
  ExportCacheSettingsSchema,
  ExportCacheCapacitySchema,
} from "../../shared/collection-export.js";
import { api } from "../api/api.js";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { Switch } from "../components/ui/switch.js";

const path = "/api/settings/export-cache";
const queryKey = ["settings", "export-cache"];

export function useExportCacheSettings() {
  return useQuery({
    queryKey,
    queryFn: async ({ signal }) =>
      ExportCacheSettingsSchema.parse(await api(path, undefined, signal)),
    staleTime: 0,
    gcTime: 0,
    refetchOnWindowFocus: true,
    retry: false,
  });
}

export function ExportCacheControl() {
  const client = useQueryClient();
  const settings = useExportCacheSettings();
  const [draft, setDraft] = useState<string>();
  const capacity = draft ?? settings.data?.capacityMiB.toString() ?? "";
  const valid = ExportCacheCapacitySchema.safeParse(
    capacity ? Number(capacity) : NaN,
  );
  const save = useMutation({
    mutationFn: async (
      update: { enabled: boolean } | { capacityMiB: number },
    ) => ExportCacheSettingsSchema.parse(await api(path, update)),
    onSuccess: async (value, update) => {
      await client.cancelQueries({ queryKey });
      client.setQueryData(queryKey, value);
      if ("capacityMiB" in update) {
        setDraft(undefined);
        toast.success("导出缓存上限已保存");
      }
    },
    onError: () => client.invalidateQueries({ queryKey }),
  });
  const readOnly = settings.data?.readOnly;
  const error = save.error ?? settings.error;
  return (
    <div className="mt-4 space-y-2">
      <div className="flex items-center justify-between gap-3">
        <label
          className="settings-field-label cursor-pointer"
          htmlFor="export-cache-enabled"
        >
          轨迹导出缓存
        </label>
        <Switch
          id="export-cache-enabled"
          checked={
            save.isPending && "enabled" in save.variables
              ? save.variables.enabled
              : (settings.data?.enabled ?? false)
          }
          disabled={!settings.data?.capacityMiB || readOnly || save.isPending}
          aria-busy={settings.isPending || save.isPending}
          onCheckedChange={(enabled) => save.mutate({ enabled })}
        />
      </div>
      <form
        className="space-y-2"
        noValidate
        onSubmit={(event) => {
          event.preventDefault();
          if (
            settings.data &&
            !readOnly &&
            !save.isPending &&
            valid.success &&
            valid.data !== settings.data.capacityMiB
          )
            save.mutate({ capacityMiB: valid.data });
        }}
      >
        <label className="settings-field-label" htmlFor="export-cache-capacity">
          轨迹导出缓存上限（MiB）
        </label>
        <div className="flex gap-2">
          <Input
            id="export-cache-capacity"
            className="w-44 grow"
            type="number"
            min={0}
            max={4096}
            step={1}
            value={capacity}
            disabled={!settings.data || readOnly || save.isPending}
            aria-invalid={draft !== undefined && !valid.success}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Button
            type="submit"
            aria-label="保存导出缓存上限"
            disabled={
              !settings.data ||
              readOnly ||
              save.isPending ||
              !valid.success ||
              valid.data === settings.data.capacityMiB
            }
          >
            保存
          </Button>
        </div>
        {draft !== undefined && !valid.success && (
          <p role="alert" className="text-sm text-destructive">
            导出缓存容量需为 0–4096 MiB 的整数
          </p>
        )}
      </form>
      {readOnly && (
        <p className="text-sm text-muted-foreground">
          轨迹导出缓存由服务端配置控制。
        </p>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error.message}
        </p>
      )}
      {settings.isError && (
        <Button onClick={() => void settings.refetch()}>
          重试读取导出缓存设置
        </Button>
      )}
    </div>
  );
}

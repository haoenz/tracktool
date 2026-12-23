import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  TileCacheCapacitySchema,
  TileCacheSettingsSchema,
  type TileCacheSettings,
} from "../../shared/tile-cache.js";
import { api } from "../api/api.js";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";

export function TileCacheControl() {
  const [settings, setSettings] = useState<TileCacheSettings>();
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [retry, setRetry] = useState(0);
  const loading = !settings && !message;
  useEffect(() => {
    const controller = new AbortController();
    setMessage("");
    void api("/api/settings/tile-cache", undefined, controller.signal)
      .then((body) => {
        const value = TileCacheSettingsSchema.parse(body);
        setSettings(value);
        setDraft(String(value.capacityMiB));
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setMessage(
            error instanceof Error ? error.message : "读取缓存设置失败",
          );
      });
    return () => controller.abort();
  }, [retry]);
  const save = async () => {
    const parsed = TileCacheCapacitySchema.safeParse(Number(draft));
    if (!draft || !parsed.success) {
      setMessage("请输入 0–4096 MiB 的整数");
      return;
    }
    setBusy(true);
    setMessage("");
    try {
      const value = TileCacheSettingsSchema.parse(
        await api("/api/settings/tile-cache", { capacityMiB: parsed.data }),
      );
      setSettings(value);
      setDraft(String(value.capacityMiB));
      toast.success("缓存容量已保存并生效", { id: "tile-cache-saved" });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "保存缓存设置失败");
    } finally {
      setBusy(false);
    }
  };
  return (
    <form
      className="mt-4 space-y-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && settings && !settings.readOnly) void save();
      }}
    >
      <label className="settings-field-label" htmlFor="tile-cache-capacity">
        服务端瓦片缓存上限（MiB）
      </label>
      <div className="flex gap-2">
        <Input
          id="tile-cache-capacity"
          className="w-44 grow"
          type="number"
          min={0}
          max={4096}
          step={1}
          value={draft}
          placeholder={loading ? "正在读取缓存设置…" : undefined}
          aria-busy={loading}
          disabled={!settings || settings.readOnly || busy}
          aria-describedby={settings?.readOnly ? "tile-cache-help" : undefined}
          onChange={(event) => {
            setDraft(event.target.value);
            setMessage("");
          }}
        />
        <Button
          type="submit"
          loading={busy}
          disabled={
            !settings ||
            settings.readOnly ||
            !draft ||
            draft === String(settings.capacityMiB)
          }
        >
          保存
        </Button>
      </div>
      {settings?.readOnly && (
        <p id="tile-cache-help" className="text-sm text-muted-foreground">
          容量由服务端配置控制。
        </p>
      )}
      {message && (
        <p role="status" className="text-sm">
          {message}
        </p>
      )}
      {!settings && message && (
        <Button onClick={() => setRetry(retry + 1)}>重试读取缓存设置</Button>
      )}
    </form>
  );
}

import { Progress } from "../components/ui/progress.js";
import { useState, useEffect } from "react";
import { Button } from "../components/controls/button.js";
import { Input } from "../components/ui/input.js";
import { Select } from "../components/controls/select.js";
import { Switch } from "../components/ui/switch.js";
import { localSize, type Store } from "../cache/local-store.js";
import {
  preferences,
  configure,
  clearLocal,
  changes,
  stats,
  MiB,
  storageError,
} from "../cache/cache-options.js";
import { toast } from "sonner";

const size = (bytes: number) =>
  bytes < MiB
    ? `${(bytes / 1024).toFixed(1)} KiB`
    : `${(bytes / MiB).toFixed(2)} MiB`;
function Persistence() {
  const [state, setState] = useState<
    "checking" | "unavailable" | "yes" | "no" | "denied" | "pending"
  >("checking");
  useEffect(() => {
    if (!navigator.storage?.persisted || !navigator.storage.persist) {
      setState("unavailable");
      return;
    }
    void navigator.storage
      .persisted()
      .then((yes) => setState(yes ? "yes" : "no"))
      .catch(() => setState("unavailable"));
  }, []);
  const request = async () => {
    setState("pending");
    try {
      setState((await navigator.storage.persist()) ? "yes" : "denied");
    } catch {
      setState("denied");
    }
  };
  return (
    <div className="space-y-1">
      <p role="status" className="text-xs text-muted-foreground">
        {state === "yes"
          ? "已启用持久存储，仍可手动清空本机缓存。"
          : state === "unavailable"
            ? "此浏览器不支持申请持久存储。"
            : state === "denied"
              ? "浏览器未批准持久存储，现有缓存仍可使用。"
              : "持久存储可降低空间不足时浏览器自动清理本站缓存的概率。"}
      </p>
      {["no", "denied", "pending"].includes(state) && (
        <Button loading={state === "pending"} onClick={() => void request()}>
          申请持久存储
        </Button>
      )}
    </div>
  );
}
export function LocalCacheSettings() {
  const progress = stats.progress;
  const [draft, setDraft] = useState({
    ...preferences,
    maps: String(preferences.maps),
    tracks: String(preferences.tracks),
  });
  const [sizes, setSizes] = useState({ maps: 0, tracks: 0 });
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const refresh = () =>
      void Promise.all([localSize("maps"), localSize("tracks")])
        .then(([maps, tracks]) => setSizes({ maps, tracks }))
        .catch(() => {
          storageError();
          setSizes({ maps: 0, tracks: 0 });
        });
    refresh();
    const timer = setInterval(refresh, 1000);
    return () => clearInterval(timer);
  }, []);
  const run = async (action: () => Promise<void>, message: string) => {
    setBusy(true);
    try {
      await action();
      toast.success(message);
    } catch {
      storageError();
      toast.error("无法更新本机缓存");
    } finally {
      setBusy(false);
    }
  };
  const field = (store: Store, title: string) => (
    <div className="space-y-1">
      <label className="settings-field-label" htmlFor={"cache-" + store}>
        {title}上限（MiB）
      </label>
      <div className="flex items-center gap-2">
        <Input
          id={"cache-" + store}
          type="number"
          min={0}
          max={4096}
          step={1}
          required
          value={draft[store]}
          onChange={(e) => setDraft({ ...draft, [store]: e.target.value })}
        />
        <Button
          disabled={busy}
          onClick={() =>
            void run(() => clearLocal(store), `已清空本机${title}`)
          }
        >
          清空{title}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">已用 {size(sizes[store])}</p>
    </div>
  );
  return (
    <div className="mt-4 space-y-4 text-sm">
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy)
            void run(
              () =>
                configure({
                  ...draft,
                  maps: Number(draft.maps),
                  tracks: Number(draft.tracks),
                }),
              "本机设置已应用",
            );
        }}
      >
        <label className="settings-field-label" htmlFor="cache-mode">
          底图加载方式
        </label>
        <Select
          id="cache-mode"
          value={draft.mode}
          onChange={(mode) => setDraft({ ...draft, mode })}
          options={[
            { value: "auto", label: "自动直连，失败走服务端" },
            { value: "prefer-server", label: "优先服务端，失败直连" },
            { value: "server", label: "仅服务端" },
          ]}
        />
        <p className="text-muted-foreground">
          直连时图源会收到浏览器的 IP 和瓦片位置。重投影、矢量底图处理和 PNG
          出图始终由服务端完成。
        </p>
        {field("maps", "地图缓存")}
        {field("tracks", "轨迹缓存")}
        <p className="text-muted-foreground">
          设为 0
          会清空并关闭对应缓存。开启轨迹缓存后，浏览器会在后台下载原始坐标、时间、海拔和设备读数，退出登录后仍保留在本机。
        </p>
        <label className="flex items-center justify-between gap-2">
          本机生成概览瓦片
          <Switch
            checked={draft.experiment}
            disabled={!Number(draft.tracks)}
            onCheckedChange={(experiment) => setDraft({ ...draft, experiment })}
          />
        </label>
        <p className="text-muted-foreground">
          同步后按需生成。密集区域或生成失败时自动使用服务端瓦片。
        </p>
        <Button type="submit" variant="default" loading={busy}>
          应用设置
        </Button>
      </form>
      <div className="space-y-2 border-t pt-3 tabular-nums">
        <p>{stats.sync}</p>
        {progress && progress.total > 0 && (
          <Progress
            aria-label="轨迹采样同步进度"
            value={Math.floor((progress.completed * 100) / progress.total)}
          />
        )}
        <Persistence />
        <Button
          disabled={busy || !preferences.tracks}
          onClick={() => changes.dispatchEvent(new Event("sync"))}
        >
          重新同步轨迹
        </Button>
        <h3 className="font-medium">本页使用统计</h3>
        <p>
          地图命中 {stats.mapHits} / {stats.mapReads}，读取{" "}
          {size(stats.mapBytes)}
        </p>
        <p>
          图源直连 {stats.direct} 次，{size(stats.directBytes)}
        </p>
        <p>
          服务端地图 {stats.server} 次，{size(stats.serverBytes)}，切换线路{" "}
          {stats.fallback} 次
        </p>
        <p>
          轨迹详情命中 {stats.trackHits} / {stats.trackReads}，同步下载{" "}
          {size(stats.packedBytes)}
        </p>
        <p>
          分析缓存命中 {stats.analysisHits} / {stats.analysisReads}
        </p>
        <p>
          概览瓦片本机 {stats.localTiles}，服务端 {stats.remoteTiles}
        </p>
        <p className="text-xs text-muted-foreground">
          按浏览器读取的资源大小统计，含 HTTP
          缓存。轨迹同步按压缩包大小统计。清空仅影响本机数据库。
        </p>
        {stats.error && <p role="alert">{stats.error}</p>}
      </div>
    </div>
  );
}

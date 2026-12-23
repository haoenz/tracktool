import { LocalCacheSettings } from "./local-cache-settings.js";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ChevronRight,
  HardDrive,
  LogOut,
  Map,
  Route,
  Server,
} from "lucide-react";
import { Button } from "../components/controls/button.js";
import { Select } from "../components/controls/select.js";
import { PanelHeader } from "../components/panel-header.js";
import { ExportCacheControl } from "./export-cache-settings.js";
import { TileCacheControl } from "./tile-cache-settings.js";
import { useTheme } from "../app/theme.js";

const sections = [
  { id: "map", title: "地图设置", icon: Map },
  { id: "tracks", title: "轨迹样式", icon: Route },
  { id: "local", title: "本机缓存", icon: HardDrive },
  { id: "server", title: "服务端配置", icon: Server },
] as const;

export default function Settings({
  children,
  tracks,
  status,
}: {
  children?: ReactNode;
  tracks?: ReactNode;
  status?: ReactNode;
}) {
  const { theme, setTheme } = useTheme();
  const canLogout =
    document.querySelector<HTMLMetaElement>('meta[name="tracktool-logout"]')
      ?.content === "/cdn-cgi/access/logout";
  const [section, setSection] = useState<(typeof sections)[number]>();
  const panel = useRef<HTMLDivElement>(null);
  const previousSection = useRef(section);
  useLayoutEffect(() => {
    if (previousSection.current === section) return;
    const target = panel.current?.querySelector<HTMLElement>(
      section
        ? "h2"
        : `[data-settings-section="${previousSection.current?.id}"]`,
    );
    previousSection.current = section;
    target?.focus({ preventScroll: true });
    const controls = panel.current?.closest(".map-controls");
    if (controls) controls.scrollTop = 0;
  }, [section]);
  return (
    <div className="settings-panel" ref={panel}>
      <PanelHeader
        title={section?.title ?? "设置"}
        backLabel={section ? "返回设置" : undefined}
        onBack={section ? () => setSection(undefined) : undefined}
      />
      {status}
      {section?.id === "map" ? (
        <>{children ?? <p>地图资源就绪后可调整地图设置。</p>}</>
      ) : section?.id === "tracks" ? (
        <>{tracks ?? <p>地图资源就绪后可调整轨迹样式。</p>}</>
      ) : section?.id === "local" ? (
        <LocalCacheSettings />
      ) : section?.id === "server" ? (
        <>
          <p className="mt-4 text-sm text-muted-foreground">
            两项缓存合计最多 4096 MiB。设为 0 可停用该项缓存。
          </p>
          <TileCacheControl />
          <ExportCacheControl />
        </>
      ) : (
        <>
          <div className="settings-appearance">
            <label
              className="settings-field-label"
              htmlFor="settings-appearance"
            >
              配色
            </label>
            <Select
              id="settings-appearance"
              aria-label="配色"
              value={theme}
              onChange={setTheme}
              options={[
                { value: "light", label: "浅色" },
                { value: "dark", label: "深色" },
                { value: "system", label: "跟随系统" },
              ]}
            />
          </div>
          <div className="mt-4 grid">
            {sections.map((item) => (
              <Button
                key={item.id}
                data-settings-section={item.id}
                block
                variant="ghost"
                className="h-12 justify-start"
                onClick={() => setSection(item)}
              >
                <item.icon aria-hidden="true" />
                {item.title}
                <ChevronRight className="ml-auto" aria-hidden="true" />
              </Button>
            ))}
          </div>
          {canLogout && (
            <Button
              block
              variant="ghost"
              className="h-12 justify-start"
              onClick={() => window.location.assign("/cdn-cgi/access/logout")}
            >
              <LogOut aria-hidden="true" />
              退出登录
            </Button>
          )}
        </>
      )}
    </div>
  );
}

#!/bin/bash
set -euo pipefail
base=/opt/tracktool
envfile=/etc/tracktool/service.env
home=/var/lib/tracktool

fail() { echo "$*" >&2; exit 1; }

as_app() {
  runuser -u tracktool -- env HOME="$home" PLAYWRIGHT_BROWSERS_PATH=/var/cache/tracktool/browsers \
    PATH="$home/.nvm/versions/node/v26.11.1/bin:$home/.local/share/pnpm/bin:/usr/bin:/bin" "$@"
}

# Use SQLite so the probe also sees commits in the WAL.
archive_info() {
  as_app node --input-type=module -e '
    import { DatabaseSync } from "node:sqlite";
    const db = new DatabaseSync(process.argv[1], {readOnly: true});
    db.exec("BEGIN");
    const { user_version } = db.prepare("PRAGMA user_version").get();
    const { archive_id, revision, storage_revision } = db.prepare(
      "SELECT archive_id, revision, storage_revision FROM archive_meta WHERE singleton=1"
    ).get();
    console.log(user_version, archive_id, revision, storage_revision);
    db.close();
  ' "$1/archive.sqlite3" </dev/null
}

inspect_vps() {
  previous=$(readlink -e "$base/current")
  [[ $previous == "$base/releases/"* ]] || fail "当前版本目录异常"
  archive=$(sed -n 's/^TRACKTOOL_ARCHIVE=//p' "$envfile")
  [[ $archive =~ ^"$home"/data/[a-zA-Z0-9_-]+$ ]] || fail "请核对归档路径"
  info=$(archive_info "$archive")
  [[ $info =~ ^[0-9]+\ [a-zA-Z0-9_-]+\ [0-9]+\ [0-9]+$ ]] || fail "主库元数据无效"
  read -r schema identity revision storage <<< "$info"
  state=$(systemctl is-active tracktool || true)
  echo "VPS 当前版本 $previous，服务 $state，归档 $archive，修订 $revision，schema $schema → $target"
  if [[ $mode == --status ]]; then return; fi
  if [[ $mode == --upgrade-10 && $schema != 10 ]]; then fail "当前归档并非 schema 10"; fi
  if [[ $schema == "$target" ]]; then
    [[ $state == active ]] || fail "服务未运行，已取消常规发布"
    echo "沿用 VPS 现有归档"
  elif [[ $schema == 10 && $target == 11 ]]; then
    [[ $state == active || $state == inactive ]] || fail "请先检查服务状态"
    echo "将备份 VPS 主库并升级到独立的 schema 11 归档"
  else
    fail "没有从 schema $schema 到 $target 的自动升级步骤，已取消发布"
  fi
}

install_vps() {
  release=$(mktemp -d "$base/releases/$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  chown tracktool:tracktool "$release"
  cd "$release"
  as_app tar -xf -
  as_app sha256sum -c SHA256SUMS
  as_app bash -e -s -- "$target" <<'INSTALL'
echo '{"private":true,"type":"module","packageManager":"pnpm@12.10.1","dependencies":{"tracktool":"file:tracktool.tgz"}}' > package.json
printf 'packages:\n  - .\nallowBuilds:\n  better-sqlite3: true\n  sharp: true\n' > pnpm-workspace.yaml
pnpm install
node --input-type=module -e '
  import { SCHEMA_VERSION } from "./node_modules/tracktool/dist/node/infrastructure/archive/schema.js";
  if (SCHEMA_VERSION !== Number(process.argv[1])) throw new Error("发布包与预期的归档版本不一致");
' "$1"
node node_modules/tracktool/dist/node/cli/main.js setup chromium
node scripts/release/verify-package.mjs . verification
INSTALL
}

switch_release() {
  ln -s "$1" "$base/.next-$$"
  mv -Tf "$base/.next-$$" "$base/current"
}

rollback() {
  trap - EXIT
  echo "发布失败，正在恢复 $previous" >&2
  systemctl stop tracktool
  if [[ -n $saved ]]; then mv -f "$saved" "$envfile"; fi
  switch_release "$previous"
  if [[ $state == active ]]; then systemctl start tracktool; fi
  exit 1
}

upgrade_vps() {
  next=$home/data/archive11-${release##*/}
  as_app ln -s node_modules/tracktool/dist dist
  # Resolve through the installed package even with pnpm's isolated linker.
  as_app node --input-type=module -e '
    import { createRequire } from "node:module";
    import { dirname } from "node:path";
    import { symlinkSync } from "node:fs";
    const require = createRequire(import.meta.resolve("tracktool"));
    symlinkSync(dirname(require.resolve("better-sqlite3/package.json")), "node_modules/better-sqlite3");
  '
  as_app node scripts/upgrade-archive-schema10.ts "$archive/archive.sqlite3" "$next/archive.sqlite3"
  [[ $(archive_info "$next") == "$target $identity $revision $((storage + 1))" ]] || fail "升级后的归档身份或修订不符"
  [[ $(archive_info "$archive") == "$info" ]] || fail "升级期间主库发生变化，已取消切换"
  copy=$(mktemp "$envfile.XXXXXX")
  cp -p "$envfile" "$copy"
  saved=$copy
  sed -i "s|^TRACKTOOL_ARCHIVE=.*|TRACKTOOL_ARCHIVE=$next|" "$envfile"
}

activate_vps() {
  [[ $(readlink -e "$base/current") == "$previous" &&
     $(systemctl is-active tracktool || true) == "$state" &&
     $(sed -n 's/^TRACKTOOL_ARCHIVE=//p' "$envfile") == "$archive" ]] || fail "服务或归档位置已变更，取消切换"
  saved=
  trap rollback EXIT
  trap 'exit 1' HUP INT TERM
  systemctl stop tracktool
  # Include edits made during installation, but never switch to an unrelated archive.
  info=$(archive_info "$archive")
  [[ $info =~ ^"$schema $identity "[0-9]+\ [0-9]+$ ]] || fail "主库身份或结构已改变，取消切换"
  read -r schema identity revision storage <<< "$info"
  systemctl start tracktool-backup
  next=$archive
  if [[ $schema != "$target" ]]; then upgrade_vps; fi
  switch_release "$release"
  systemctl start tracktool
  as_app node scripts/release/check-vps.mjs "$next" "$identity" "$revision"
  systemctl is-active --quiet tracktool
  trap - EXIT HUP INT TERM
  if [[ -n $saved ]]; then unlink "$saved"; fi
  echo "发布成功 $release，原版本 $previous，主库 $next"
}

deploy_vps() {
  mode=$2
  target=$3
  cd "$home"
  if [[ $1 == check ]]; then
    inspect_vps
    return
  fi
  [[ $1 == install && ( $mode == --publish || $mode == --upgrade-10 ) ]] || exit 1
  exec 9>/run/tracktool-deploy.lock
  flock -n 9 || fail "已有发布任务正在运行"
  inspect_vps
  install_vps
  activate_vps
}

if [[ -z ${BASH_SOURCE[0]:-} || ${BASH_SOURCE[0]} == "$0" ]]; then
  deploy_vps "$@"
fi

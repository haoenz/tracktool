#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../.."
mode=${1:---publish}
case "$mode" in
  --publish|--upgrade-10|--status|--dry-run) ;;
  *) echo "用法：pnpm deploy:vps [--status | --dry-run | --upgrade-10]" >&2; exit 1 ;;
esac
(( $# <= 1 )) || exit 1

remote=scripts/release/activate-vps.sh
target=$(node --input-type=module -e 'import { SCHEMA_VERSION } from "./src/infrastructure/archive/schema.ts"; console.log(SCHEMA_VERSION)')
[[ $target =~ ^[1-9][0-9]*$ ]] || exit 1
if [[ $mode != --dry-run ]]; then
  config=deploy/local/ssh-host
  if [[ ! -f $config || ! -r $config ]]; then
    echo "请在 $config 中填写 VPS 的 SSH 别名。" >&2
    exit 1
  fi
  host=$(<"$config")
  if [[ ! $host =~ ^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$ ]]; then
    echo "$config 只能填写一个 SSH 别名。" >&2
    exit 1
  fi
  ssh -o BatchMode=yes "$host" "bash -s -- check $mode $target" < "$remote"
  if [[ $mode == --status ]]; then exit 0; fi
fi

pnpm check
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
# Stage only runtime files so ignored screenshots and local data stay local.
mkdir "$tmp/package"
cp -r dist package.json README.md THIRD_PARTY_NOTICES.md "$tmp/package/"
(cd "$tmp/package" && pnpm pack --pack-destination "$tmp")
mv "$tmp"/tracktool-*.tgz "$tmp/tracktool.tgz"
(cd "$tmp" && sha256sum tracktool.tgz > SHA256SUMS)
files=(scripts/release/verify-package.mjs scripts/release/check-vps.mjs
  scripts/upgrade-archive-schema10.ts tests/ts/fixtures/maps/archive.sqlite3
  "tests/ts/fixtures/m4/2026-10-01 轨迹.kml")
tar -cf "$tmp/release.tar" "${files[@]}" -C "$tmp" tracktool.tgz SHA256SUMS
if [[ $mode == --dry-run ]]; then
  tar -tf "$tmp/release.tar"
  echo "本地打包完成，未连接 VPS。"
  exit 0
fi
# Keep stdin for the binary payload. Only base64 and validated flags enter the remote shell.
ssh -o BatchMode=yes "$host" "bash -c \"\$(echo $(base64 -w0 "$remote") | base64 -d)\" bash install $mode $target" < "$tmp/release.tar"

#!/bin/sh
cd -- "$(dirname -- "$0")" || exit 1
if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' '需要 Node.js 22+。请手动安装 https://nodejs.org/download 后再运行。'
  exit 1
fi
exec node ./sidesend.mjs

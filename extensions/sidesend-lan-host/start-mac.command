#!/bin/sh
# This file is the complete SideSend LAN host; no assets are fetched on launch.
for node_bin in /usr/local/bin/node /opt/homebrew/bin/node; do
  if [ -x "$node_bin" ]; then
    "$node_bin" --input-type=module -e "import{readFileSync}from'node:fs';const s=readFileSync(process.argv[1],'utf8');const k='\n::SIDESEND_JAVASCRIPT\n';const p=s.indexOf(k);if(p<0)throw Error('Invalid SideSend launch file');await import('data:text/javascript;base64,'+Buffer.from(s.slice(p+k.length)).toString('base64'));" "$0"
    status=$?
    if [ "$status" -ne 0 ]; then sleep 15; fi
    exit "$status"
  fi
done
printf '%s\n' '需要 Node.js 22+。请手动安装 https://nodejs.org/download 后再次打开启动文件。'
sleep 15
exit 1

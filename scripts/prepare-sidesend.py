"""Produce a deterministic, unpack-and-load extension containing only local runtime files."""
import json
from pathlib import Path
from zipfile import ZIP_STORED, ZipFile, ZipInfo

root = Path(__file__).resolve().parents[1]
host = root / "extensions" / "sidesend-host"
version = json.loads((host / "manifest.json").read_text())["version"]
assets = [host / name for name in ("manifest.json", "launch.js", "host.html", "host.css", "host.mjs")]
assets += [root / "lib" / name for name in ("sidesend-rtc.mjs", "sidesend-sdp.mjs")]
target = root / "public" / f"sidesend-host-{version}.zip"
with ZipFile(target, "w") as archive:
    for asset in assets:
        info = ZipInfo(asset.name, (2026, 1, 1, 0, 0, 0))
        info.create_system = 3
        info.external_attr = 0o100644 << 16
        archive.writestr(info, asset.read_bytes(), compress_type=ZIP_STORED)
print(target.name)

lan_host = root / "extensions" / "sidesend-lan-host"
lan_version = "0.3.0"
support = [lan_host / name for name in ("room.mjs", "mdns.mjs", "lan-link.mjs")]
support += [root / "lib" / "sidesend-sdp.mjs"]
modules = {path.name: path.read_text() for path in support}
for name, contents in modules.items():
    if "from './" in contents or 'from "./' in contents:
        raise ValueError(f"Unexpected linked module in {name}")

host_code = (lan_host / "sidesend.mjs").read_text()
marker = "\n::SIDESEND_JAVASCRIPT\n"
body = (
    "import { Buffer } from 'node:buffer';\n"
    "const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');\n"
    "const sources = " + json.dumps(modules, ensure_ascii=False, indent=2) + ";\n"
    "let main = " + json.dumps(host_code, ensure_ascii=False) + ";\n"
    "for (const [name, source] of Object.entries(sources)) {\n"
    "  const specifier = \"'./\" + name + \"'\";\n"
    "  if (!main.includes(specifier)) throw Error('Missing embedded SideSend module');\n"
    "  main = main.replace(specifier, JSON.stringify(moduleUrl(source)));\n"
    "}\n"
    "await import(moduleUrl(main));\n"
)
for suffix, wrapper in (("command", "start-mac.command"), ("cmd", "start-windows.cmd")):
    target = root / "public" / f"sidesend-host-{lan_version}.{suffix}"
    launcher = (lan_host / wrapper).read_text()
    if marker in launcher or marker in body:
        raise ValueError("SideSend marker must occur once")
    data = launcher.rstrip() + "\n" + marker + body
    target.write_bytes((data.replace("\n", "\r\n") if suffix == "cmd" else data).encode("utf-8"))
    print(target.name)

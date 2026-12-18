"""Produce deterministic SideSend downloads from only local source."""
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
lan_version = "0.3.9"
support = [lan_host / name for name in ("room.mjs", "mdns.mjs", "lan-link.mjs")]
support += [root / "lib" / "sidesend-sdp.mjs"]
modules = {path.name: path.read_text() for path in support}
for name, contents in modules.items():
    if "from './" in contents or 'from "./' in contents:
        raise ValueError(f"Unexpected linked module in {name}")

host_code = (lan_host / "sidesend.mjs").read_text()
marker = "\n::SIDESEND_JAVASCRIPT\n"
def bundle_body(site):
    binding = "const site = 'staging';"
    if host_code.count(binding) != 1 or site not in ("staging", "production"):
        raise ValueError("Unexpected SideSend site binding")
    compiled = host_code.replace(binding, f"const site = '{site}';")
    return (
        "import { Buffer } from 'node:buffer';\n"
        "const moduleUrl = source => 'data:text/javascript;base64,' + Buffer.from(source).toString('base64');\n"
        "const sources = " + json.dumps(modules, ensure_ascii=False, indent=2) + ";\n"
        "let main = " + json.dumps(compiled, ensure_ascii=False) + ";\n"
        "for (const [name, source] of Object.entries(sources)) {\n"
        "  const specifier = \"'./\" + name + \"'\";\n"
        "  if (!main.includes(specifier)) throw Error('Missing embedded SideSend module');\n"
        "  main = main.replace(specifier, JSON.stringify(moduleUrl(source)));\n"
        "}\n"
        "await import(moduleUrl(main));\n"
    )


def launcher_text(name, body):
    launcher = (lan_host / name).read_text()
    if marker in launcher or marker in body:
        raise ValueError("SideSend marker must occur once")
    return launcher.rstrip() + "\n" + marker + body


stage_readme = (lan_host / "README.txt").read_text()
stage_url = "https://staging.innosage-tools.pages.dev/tools/sidesend"
if stage_readme.count(stage_url) != 1:
    raise ValueError("Unexpected SideSend README site binding")

for site, label in (("staging", ""), ("production", "-prod")):
    body = bundle_body(site)
    readme = stage_readme
    if site == "production":
        readme = readme.replace(stage_url, "https://innosage-tools.pages.dev/tools/sidesend").replace("（测试）", "")
    mac_zip = root / "public" / f"sidesend-lan-mac{label}-{lan_version}.zip"
    with ZipFile(mac_zip, "w") as archive:
        for name, data, mode in (
            ("start-mac.command", launcher_text("start-mac.command", body).encode("utf-8"), 0o100755),
            ("README.txt", readme.encode("utf-8"), 0o100644),
        ):
            info = ZipInfo(name, (2026, 1, 1, 0, 0, 0))
            info.create_system = 3
            info.external_attr = mode << 16
            archive.writestr(info, data, compress_type=ZIP_STORED)
    print(mac_zip.name)

    win = root / "public" / f"sidesend-host{label}-{lan_version}.cmd"
    win.write_bytes(launcher_text("start-windows.cmd", body).replace("\n", "\r\n").encode("utf-8"))
    print(win.name)

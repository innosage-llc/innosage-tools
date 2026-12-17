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

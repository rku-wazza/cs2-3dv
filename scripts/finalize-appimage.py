#!/usr/bin/env python3
"""Mark the linuxdeploy output as a Type 2 AppImage and install it at project root."""
from pathlib import Path
import os
import shutil
import subprocess
import tempfile

root = Path(__file__).resolve().parent.parent
bundle_dir = root / "src-tauri/target/release/bundle/appimage"
bundles = sorted(bundle_dir.glob("*.AppImage"), key=lambda item: item.stat().st_mtime, reverse=True)
if not bundles:
    raise SystemExit(f"No x86_64 AppImage found in {bundle_dir}")
bundle = bundles[0]
destination = root / "CS2-Demo-Viewer-x86_64.AppImage"
if not bundle.is_file():
    raise SystemExit(f"AppImage bundle not found: {bundle}")
with bundle.open("r+b") as image:
    if image.read(4) != b"\x7fELF":
        raise SystemExit("Bundle does not begin with an ELF runtime")
    image.seek(8)
    image.write(b"AI\x02")
bundle.chmod(0o755)
# Copy to a sibling temporary file and replace atomically. Truncating an AppImage
# that the user currently has open fails with ETXTBSY on Linux; rename replacement
# lets the running process keep using its old inode while future launches get new.
with tempfile.NamedTemporaryFile(prefix=f".{destination.name}.", dir=root, delete=False) as temporary:
    temporary_path = Path(temporary.name)
try:
    shutil.copy2(bundle, temporary_path)
    temporary_path.chmod(0o755)
    os.replace(temporary_path, destination)
finally:
    temporary_path.unlink(missing_ok=True)
# Ensure the runtime can still inspect the patched image and report its version.
subprocess.run([str(destination), "--appimage-version"], check=True)
print(f"Created Type 2 AppImage: {destination} ({destination.stat().st_size / 1024 / 1024:.2f} MiB)")

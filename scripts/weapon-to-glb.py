#!/usr/bin/env python3
"""Pack a Source 2 Viewer weapon export (gltf + external bin + PNG textures)
into one self-contained GLB for the CS2 Demo Viewer viewmodels.

Usage: weapon-to-glb.py <weapon_dir> <out.glb> [max_texture_dim]

- Embeds the geometry buffer and all textures into a single GLB.
- Downscales textures to max_texture_dim (the raw exports are up to 4K and
  weigh ~13 MB each; the viewmodel only occupies a small screen area).
- Renders only the HD body variant: the export lists body_legacy and body_hd
  as siblings of the weapon rig, both skinned to the same skeleton — keeping
  both visible would double-render. The legacy node is orphaned (kept in the
  file, removed from the scene) so nothing else breaks.
"""
import json
import os
import struct
import sys

from PIL import Image

CHUNK_JSON = 0x4E4F534A  # 'JSON' chunk type per the GLB spec
CHUNK_BIN = 0x004E4942   # 'BIN'


def pad4(data: bytes, fill: bytes = b"\x00") -> bytes:
    r = len(data) % 4
    return data if r == 0 else data + fill * (4 - r)


def main() -> None:
    if len(sys.argv) < 3:
        print(__doc__)
        sys.exit(1)
    src, out = sys.argv[1], sys.argv[2]
    max_dim = int(sys.argv[3]) if len(sys.argv) > 3 else 1024

    # Match the WEAPON gltf only: ends with _mag.gltf / _physics.gltf are the
    # magazine and physics proxies (mag7's own name contains _mag7 — filter on
    # the SUFFIX, not a substring).
    import re as _re
    _cands=[f for f in os.listdir(src) if f.endswith(".gltf") and not _re.search(r"_(mag|physics)(\.gltf)?$", f)]
    # Deterministic: the actual weapon model is the weapon_* gltf when present
    # (elite also ships an eholster gltf in the same folder).
    _cands.sort(key=lambda f: (not f.startswith("weapon_"), f))
    gltf_path = os.path.join(src, _cands[0])
    gltf = json.load(open(gltf_path))
    base = os.path.dirname(gltf_path)

    # Original geometry buffer: the first buffer, always an external .bin here.
    bin_path = os.path.join(base, gltf["buffers"][0]["uri"])
    geom = open(bin_path, "rb").read()

    # Resize + re-encode textures.
    images, pngs = gltf.get("images", []), []
    for img in images:
        p = os.path.join(base, img["uri"])
        im = Image.open(p)
        w, h = im.size
        if max(w, h) > max_dim:
            s = max_dim / max(w, h)
            im = im.resize((max(1, int(w * s)), max(1, int(h * s))), Image.LANCZOS)
        if im.mode not in ("RGB", "RGBA"):
            im = im.convert("RGB")
        pngs.append(im.tobytes() if False else _encode(im))

    # Assemble the binary chunk: geometry buffer at offset 0 (existing
    # bufferViews keep pointing at it), then every resized PNG as a new
    # bufferView referenced by its image.
    chunks, images_bin = [pad4(geom)], len(pad4(geom))
    new_views = []
    for png in pngs:
        padded = pad4(png)
        new_views.append({
            "buffer": 0,
            "byteOffset": images_bin,
            "byteLength": len(png),
        })
        images_bin += len(padded)
        chunks.append(padded)
    blob = b"".join(chunks)

    for view in new_views:
        gltf.setdefault("bufferViews", []).append(view)
    for i, img in enumerate(images):
        img.pop("uri", None)
        img["bufferView"] = len(gltf["bufferViews"]) - len(images) + i
        img["mimeType"] = "image/png"
    gltf["buffers"] = [{"byteLength": len(blob)}]

    # Hide the legacy body variant: keep the node (skinned references stay
    # valid) but drop it from the scene so only body_hd renders.
    scene = gltf["scenes"][0]
    scene["nodes"] = [n for n in scene["nodes"]
                      if not str(gltf["nodes"][n].get("name", "")).endswith(".body_legacy")]

    json_bytes = pad4(json.dumps(gltf, separators=(",", ":")).encode(), b" ")
    bin_bytes = pad4(blob)
    total = 12 + 8 + len(json_bytes) + 8 + len(bin_bytes)
    with open(out, "wb") as f:
        f.write(struct.pack("<III", 0x46546C67, 2, total))
        f.write(struct.pack("<II", len(json_bytes), CHUNK_JSON))
        f.write(json_bytes)
        f.write(struct.pack("<II", len(bin_bytes), CHUNK_BIN))
        f.write(bin_bytes)
    print(f"{out}: {os.path.getsize(out)/1e6:.1f} MB "
          f"(textures capped at {max_dim}px, {len(pngs)} images)")


def _encode(im):
    import io
    b = io.BytesIO()
    im.save(b, "PNG", optimize=True)
    return b.getvalue()


if __name__ == "__main__":
    main()

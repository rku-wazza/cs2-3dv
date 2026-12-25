#!/usr/bin/env python3
"""Pack de_mirage's baked CS2 lightmaps into web assets.

Usage: python3 dev/scripts/extract-lightmaps.py de_mirage

Source (VPK, decompiled with Source2Viewer-CLI):
  maps/<map>/lightmaps/irradiance.vtex_c            -> 8192x8192 linear float32 EXR
  maps/<map>/lightmaps/direct_light_shadows.vtex_c  -> 8192x8192 grayscale PNG

Output (assets/maps):
  <map>.irradiance.webp  1024x1024, 8x8 linear mean, HDR scale 4.0, gamma 1/2.2
  <map>.shadows.webp     2048x2048, 4x4 mean grayscale

Both are written unflipped (row 0 = v 0), so the viewer loads them with
flipY = false to match the glTF TEXCOORD_1 lightmap UVs.
"""
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

import numpy as np
from PIL import Image
import OpenEXR

VPK = '/home/r3try/Data/BACKUP/cs2_files/de_mirage.vpk'
CLI = '/home/r3try/source2viewer-cli/Source2Viewer-CLI'
OUT_DIR = str(Path(__file__).resolve().parent.parent / 'assets' / 'maps')
TMP_DIR = str(Path(__file__).resolve().parent.parent / '.pack-tmp')

# HDR headroom: irradiance p99.9 is ~2.9, max ~31.9. Dividing by 4 keeps the
# interior fixtures and sunlit floors unclipped (only the top 0.2% clamps).
HDR_SCALE = 4.0
GAMMA = 1.0 / 2.2

FILES = [
    'maps/{map}/lightmaps/irradiance.vtex_c',
    'maps/{map}/lightmaps/direct_light_shadows.vtex_c',
]


def find_output(root, name):
    for dirpath, _dirnames, filenames in os.walk(root):
        for fn in filenames:
            if fn == name:
                return os.path.join(dirpath, fn)
    raise FileNotFoundError(name)


def extract(map_name, tmpdir):
    paths = ','.join(f.format(map=map_name) for f in FILES)
    cmd = [CLI, '-i', VPK, '-d', '-f', paths, '-o', tmpdir]
    print('+', ' '.join(cmd))
    subprocess.run(cmd, check=True, stdout=subprocess.DEVNULL)
    return find_output(tmpdir, 'irradiance.exr'), find_output(tmpdir, 'direct_light_shadows.png')


def downsample_exr_rgb(path, step):
    """Return (H/step, W/step, 3) float32 means of the EXR's RGB channels.

    The 8192x8192 RGBA array is ~1 GB in float32, so each channel is
    downsampled in 1024-source-row bands (a ~33 MB temporary) instead of
    reshaping whole channels at once.
    """
    f = OpenEXR.File(path)
    ch = f.parts[0].channels
    if 'RGBA' in ch or 'RGB' in ch:
        arr = ch['RGBA' if 'RGBA' in ch else 'RGB'].pixels
        if not (isinstance(arr, np.ndarray) and arr.dtype == np.float32):
            arr = np.asarray(arr, dtype=np.float32)
        h, w = arr.shape[0], arr.shape[1]
        out = np.empty((h // step, w // step, 3), dtype=np.float32)
        band = 1024 // step
        for c in range(3):
            chan = arr[..., c]
            for y0 in range(0, h // step, band):
                rows = np.array(chan[y0 * step:(y0 + band) * step], copy=True)
                out[y0:y0 + band, :, c] = rows.reshape(
                    -1, step, w // step, step).mean(axis=(1, 3))
        return out
    names = [n for n in ('R', 'G', 'B') if n in ch] or [list(ch.keys())[0]]
    chans = [np.asarray(ch[n].pixels, dtype=np.float32) for n in names]
    chans = chans * (3 // len(chans)) + chans[:3 - len(chans) * (3 // len(chans))]
    rgb = np.stack(chans[:3], axis=-1)
    h, w, _ = rgb.shape
    return rgb.reshape(h // step, step, w // step, step, 3).mean(axis=(1, 3))


def encode_irradiance(exr_path, out_path):
    rgb = np.clip(downsample_exr_rgb(exr_path, 8) / HDR_SCALE, 0.0, 1.0)
    enc = (np.power(rgb, GAMMA) * 255.0 + 0.5).astype(np.uint8)
    img = Image.fromarray(enc, 'RGB')
    img.save(out_path, 'WEBP', quality=92, method=6)
    return rgb


def encode_shadows(png_path, out_path):
    im = Image.open(png_path).convert('L')
    a = np.asarray(im, dtype=np.float32)
    h, w = a.shape
    small = a.reshape(h // 4, 4, w // 4, 4).mean(axis=(1, 3))
    Image.fromarray((small + 0.5).astype(np.uint8), 'L').save(
        out_path, 'WEBP', quality=90, method=6)


def main():
    if len(sys.argv) != 2:
        print('usage: extract-lightmaps.py <map>', file=sys.stderr)
        return 2
    map_name = sys.argv[1]
    os.makedirs(TMP_DIR, exist_ok=True)
    tmpdir = tempfile.mkdtemp(prefix='cs2lm-', dir=TMP_DIR)
    try:
        exr_path, png_path = extract(map_name, tmpdir)
        print('EXR ', exr_path, os.path.getsize(exr_path), 'bytes')
        print('PNG ', png_path, os.path.getsize(png_path), 'bytes')
        os.makedirs(OUT_DIR, exist_ok=True)
        irr_out = os.path.join(OUT_DIR, f'{map_name}.irradiance.webp')
        shd_out = os.path.join(OUT_DIR, f'{map_name}.shadows.webp')
        rgb = encode_irradiance(exr_path, irr_out)
        print('irradiance linear (post-scale) p50/p95/p99/max:',
              *[round(float(np.percentile(rgb, p)), 4) for p in (50, 95, 99, 100)])
        encode_shadows(png_path, shd_out)
        for p in (irr_out, shd_out):
            print(f'{p}: {os.path.getsize(p)} bytes ({os.path.getsize(p)/1024:.0f} KB)')
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)
        try:
            os.rmdir(TMP_DIR)
        except OSError:
            pass
    return 0


if __name__ == '__main__':
    sys.exit(main())

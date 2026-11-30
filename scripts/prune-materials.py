#!/usr/bin/env python3
"""Janitor for cs2_files_export/materials while Source2Viewer-CLI extracts into it.

Keeps only files the map color-bake needs:
  - decompiled .vmat text files
  - PNGs referenced by any .vmat (any texture param), plus *_color.png fallbacks
Deletes everything else (normal/gloss/mask/psd/detail maps, etc.).

Safe against the running extractor: files younger than MIN_AGE seconds are
skipped (the extractor only writes, never reads, but a half-written PNG could
otherwise be referenced by a vmat written later).
"""
import os, re, sys, time

ROOT = '/home/r3try/Data/BACKUP/cs2_files_export/materials'
MIN_AGE = 90          # seconds; skip files newer than this
LOOP = 60             # seconds between passes; 0 = single pass
SKIP_DIRS = ('tools',)  # tools/* debug materials are never needed


def keep_name(name: str) -> bool:
    lower = name.lower()
    if lower.endswith('.vmat'):
        return True
    if lower.endswith('.png'):
        base = lower[:-4]
        # Color textures: *_color.png, *_color_psd_<hash>.png (vmats reference
        # these as .vtex so the refs scan can't rescue them), and VRF-generated
        # tint pngs (*_vmat_g_tcolor_*).
        return (re.search(r'(_colou?r|_tcolor)(_[0-9a-f]{6,})?$', base) is not None
                or '_vmat_g_tcolor_' in base)
    return False


def collect_refs(vmats):
    """Basenames of PNGs referenced by any vmat (used to rescue odd names)."""
    ref = re.compile(r'"(Texture|maps/de_|materials/)[^"]*?/([^/"]+\.png)"', re.I)
    refs = set()
    for f in vmats:
        try:
            t = open(f, 'r', errors='replace').read()
        except OSError:
            continue
        for m in ref.finditer(t):
            refs.add(m.group(2).lower())
    return refs


def pass_once():
    now = time.time()
    vmats, deletable = [], []
    for dirpath, dirnames, filenames in os.walk(ROOT, topdown=True):
        dirnames[:] = [d for d in dirnames if d not in SKIP_DIRS]
        for name in filenames:
            p = os.path.join(dirpath, name)
            lower = name.lower()
            if lower.endswith('.vmat'):
                vmats.append(p)
            elif lower.endswith('.png'):
                deletable.append((p, os.path.getmtime(p), os.path.getsize(p)))
    refs = collect_refs(vmats)
    freed = kept = skipped = 0
    for p, mtime, size in deletable:
        base = os.path.basename(p).lower()
        if now - mtime < MIN_AGE:
            skipped += 1
            continue
        if keep_name(base) or base in refs:
            kept += 1
            continue
        try:
            os.unlink(p)
            freed += size
        except OSError:
            pass
    return len(vmats), kept, skipped, freed


if __name__ == '__main__':
    single = '--once' in sys.argv
    while True:
        try:
            nv, kept, skipped, freed = pass_once()
            print(f'{time.strftime("%H:%M:%S")} vmats={nv} kept={kept} '
                  f'recent={skipped} freed={freed/1e9:.2f}GB', flush=True)
        except Exception as e:
            print('error', e, flush=True)
        if single or LOOP <= 0:
            break
        time.sleep(LOOP)

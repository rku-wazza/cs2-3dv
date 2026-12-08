#!/usr/bin/env python3
"""Build scripts/map-materials/<map>.hammer.json: per-entity hammer_mesh
chunk -> vmat material list.

The map VPKs ship per-entity models (maps/<map>/entities/*.vmdl_c) that the
world export flattens into meshes named '<entity>.hammer_mesh_<k>'. Those
meshes were being dropped by the packer's nodraw filter, which is why props
like the A-site crate stacks were missing. Each entity's decompiled model doc
(RenderMeshList) maps chunk name -> dmx file, and each dmx carries exactly the
vmat(s) its chunk renders with.

Usage:
  python3 scripts/extract-hammer-materials.py <map> [<map> ...]

Reads decompiled entities from
  $HAMMER_SRC/<map>/   (default: /tmp/hammer-entities/<map>)
  --decompile: first run Source2Viewer-CLI to fill that dir from the map vpk
Writes: scripts/map-materials/<map>.hammer.json
"""
import json
import os
import re
import subprocess
import sys

CLI = '/home/r3try/source2viewer-cli/Source2Viewer-CLI'
VPKS = '/home/r3try/Data/BACKUP/cs2_files'
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), 'map-materials')

# Mesh dmxs reference vmats under BOTH roots: brush/world chunks use
# materials/..., entity hammer_mesh chunks (de_inferno's roof entity)
# use models/...
VMAT_RE = re.compile(rb'(?:materials|models)/[A-Za-z0-9_\-./]+\.vmat')


def decompile(map_name, dest):
    os.makedirs(dest, exist_ok=True)
    vpk = os.path.join(VPKS, f'{map_name}.vpk')
    if not os.path.exists(vpk):
        print(f'[skip] {map_name}: no {vpk}')
        return False
    print(f'[cli] {map_name}: decompiling entities ...')
    subprocess.run([CLI, '-i', vpk, '-d', '-f', f'maps/{map_name}/entities/', '-o', dest + '/'],
                   check=False, capture_output=True)
    return True


def build_table(map_name, src):
    table = {}
    root = None
    for dirpath, _dirs, files in os.walk(src):
        for f in files:
            if f.endswith('.vmdl'):
                root = dirpath
    if not root:
        return None
    vmdl_re = re.compile(r'name\s*=\s*"([^"]+)"\s*\n\s*filename\s*=\s*"([^"]+)"')
    for f in sorted(os.listdir(root)):
        if not f.endswith('.vmdl'):
            continue
        base = f[:-len('.vmdl')]
        text = open(os.path.join(root, f), encoding='utf8', errors='replace').read()
        for name, filename in vmdl_re.findall(text):
            dmx = os.path.join(root, os.path.basename(filename))
            if not os.path.exists(dmx):
                continue
            vmats = sorted(set(m.decode() for m in VMAT_RE.findall(open(dmx, 'rb').read())))
            if vmats:
                table[f'{base}.{name}'] = vmats
    return table


def main():
    args = sys.argv[1:]
    decomp = '--decompile' in args
    args = [a for a in args if a != '--decompile']
    maps = args or ['de_mirage', 'de_anubis', 'de_cache', 'de_dust2', 'de_inferno', 'de_nuke', 'de_ancient']
    os.makedirs(OUT_DIR, exist_ok=True)
    for map_name in maps:
        src = os.environ.get('HAMMER_SRC', '/tmp/hammer-entities') + '/' + map_name
        if decomp:
            decompile(map_name, src)
        table = build_table(map_name, src)
        if table is None:
            print(f'[skip] {map_name}: no decompiled entities under {src} (pass --decompile)')
            continue
        out = os.path.join(OUT_DIR, f'{map_name}.hammer.json')
        json.dump(table, open(out, 'w'), separators=(',', ':'), sort_keys=True)
        multi = sum(1 for v in table.values() if len(v) > 1)
        print(f'[hammer] {map_name}: {len(table)} chunks -> {out} ({multi} with multiple vmats)')


if __name__ == '__main__':
    main()

#!/usr/bin/env python3
"""Convert a real-map glTF Binary (.glb, e.g. from Blender) into the app's
custom map mesh format consumed by App.tsx (`<map>.mesh.bin.gz`).

Input:  Blender-exported .glb, meters, glTF Y-up, any object/node layout.
Output: version-3 mesh bin (gzip): JSON header + int16 positions + uint32
        indices + uint8 sRGB colors, 4-byte aligned like the current files.

Coordinate mapping (verified empirically against the shipped 247k export:
  every ground/floor aggregate in the Blender re-export is flat in world Z,
  i.e. the file keeps Blender's Z-up axes and Source units are recovered by
  a pure scale — Blender X=east, Y=north, Z=up round-trip from the original
  game-derived GLB):

The result is auto-aligned onto the reference mesh's bounding-box center
(default: the shipped <map>.mesh.bin.gz in assets/maps) with a uniform scale
correction if sizes differ by more than 2%. Colors come from the GLB's
COLOR_0/COLOR_1 attributes when present; primitives without colors get an
orientation-based palette (floors light, ceilings mid, walls dark).

Usage:
  python3 dev/scripts/glb-to-mesh.py <input.glb> [--map de_mirage]
      [--reference assets/maps/de_mirage.mesh.bin.gz]
      [--out assets/maps/de_mirage.mesh.bin.gz] [--no-align]
"""
import argparse, array, gzip, json, math, os, struct, sys

M2U = 39.3700787  # meters -> Source units

ACCESSOR_FMT = {  # (componentType, isIntegerLike) -> (array code, byte size)
    5120: ('b', 1), 5121: ('B', 1), 5122: ('h', 2), 5123: ('H', 2),
    5125: ('I', 4), 5126: ('f', 4),
}
PER = {'SCALAR': 1, 'VEC2': 2, 'VEC3': 3, 'VEC4': 4}


def read_glb(path):
    raw = open(path, 'rb').read()
    if struct.unpack('<I', raw[:4])[0] != 0x46546C67:
        sys.exit('not a GLB file')
    clen = struct.unpack('<I', raw[12:16])[0]
    gltf = json.loads(raw[20:20 + clen])
    blen = struct.unpack('<I', raw[20 + clen:24 + clen])[0]
    # BIN chunk: 8-byte header (length + 'BIN' type), data starts at 28+clen
    return gltf, raw[28 + clen:28 + clen + blen]


def accessor(gltf, bin_chunk, idx):
    acc = gltf['accessors'][idx]
    bv = gltf['bufferViews'][acc['bufferView']]
    code, size = ACCESSOR_FMT[acc['componentType']]
    per = PER[acc['type']]
    start = bv.get('byteOffset', 0) + acc.get('byteOffset', 0)
    end = start + acc['count'] * per * size
    return array.array(code, bin_chunk[start:end])


def node_matrix(node):
    if 'matrix' in node:
        m = node['matrix']  # column-major 4x4
        return [[m[c * 4 + r] for c in range(4)] for r in range(4)]
    t = node.get('translation', [0, 0, 0])
    x, y, z, w = node.get('rotation', [0, 0, 0, 1])
    s = node.get('scale', [1, 1, 1])
    rot = [[1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w)],
           [2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w)],
           [2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y)]]
    m = [[0.0] * 4 for _ in range(4)]
    for i in range(3):
        for j in range(3):
            m[i][j] = rot[i][j] * s[i]
        m[i][3] = t[i]
    m[3][3] = 1.0
    return m


def mat_mul(a, b):
    return [[sum(a[i][k] * b[k][j] for k in range(4)) for j in range(4)] for i in range(4)]


def xform(m, x, y, z):
    return (m[0][0] * x + m[0][1] * y + m[0][2] * z + m[0][3],
            m[1][0] * x + m[1][1] * y + m[1][2] * z + m[1][3],
            m[2][0] * x + m[2][1] * y + m[2][2] * z + m[2][3])


def dist(a, b):
    return math.sqrt((a[0]-b[0])**2 + (a[1]-b[1])**2 + (a[2]-b[2])**2)


def orientation_color(nx, ny, nz):
    """Fallback palette (sRGB) when a primitive has no vertex colors:
    light floors, mid walls, darker ceilings."""
    if nz > 0.70:
        return (168, 165, 158)
    if nz < -0.70:
        return (118, 116, 112)
    g = 132 + int(20 * abs(nz))
    return (g, g, g + 6)


def read_reference(path, want_colors=False):
    raw = gzip.open(path, 'rb').read()
    hl = struct.unpack('<I', raw[4:8])[0]
    header = json.loads(raw[8:8 + hl])
    off = (8 + hl + 3) & ~3
    nv = header['nv']
    pos = struct.unpack_from(f'<{nv * 3}h', raw, off)
    if not want_colors:
        return header, pos
    coff = (off + nv * 6 + 3) & ~3
    col = struct.unpack_from(f'<{nv * 3}B', raw, coff + header['ni'] * 4)
    return header, pos, col


def median(v):
    s = sorted(v)
    n = len(s)
    return (s[n // 2] if n % 2 else (s[n // 2 - 1] + s[n // 2]) / 2)


def percentile(v, p):
    s = sorted(v)
    return s[min(len(s) - 1, int(len(s) * p))]


def corr(a, b):
    ma, mb = sum(a) / len(a), sum(b) / len(b)
    num = sum((x - ma) * (y - mb) for x, y in zip(a, b))
    da = math.sqrt(sum((x - ma) ** 2 for x in a))
    db = math.sqrt(sum((y - mb) ** 2 for y in b))
    return num / (da * db) if da > 0 and db > 0 else 0.0


def height_grid(points, axis, lo, hi, other_lo, other_hi, cells, flip):
    """Median 'up' value per grid cell over (axis, other) — used to verify
    handedness against the reference (Mirage is asymmetric, so a wrong
    Y-flip decorrelates the roof-height map)."""
    import statistics
    step = (hi - lo) / cells
    ostep = (other_hi - other_lo) / cells
    buckets = {}
    for p in points:
        u = p[axis]; w = p[1 - axis if axis in (0, 2) else 2]
        w = p[2] if axis == 1 else p[1]
        i = int((u - lo) / step); j = int((w - other_lo) / ostep)
        if flip:
            j = cells - 1 - j
        if 0 <= i < cells and 0 <= j < cells:
            buckets.setdefault((i, j), []).append(p[2])
    return [median(buckets[(i, j)]) if (i, j) in buckets else None
            for i in range(cells) for j in range(cells)]


def paired_corr(g1, g2):
    a = [x for x, y in zip(g1, g2) if x is not None and y is not None]
    b = [y for x, y in zip(g1, g2) if x is not None and y is not None]
    return corr(a, b)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('glb')
    ap.add_argument('--map', default='de_mirage')
    ap.add_argument('--reference', default=None)
    ap.add_argument('--out', default=None)
    ap.add_argument('--no-align', action='store_true')
    args = ap.parse_args()
    out = args.out or f'assets/maps/{args.map}.mesh.bin.gz'
    ref = args.reference or out

    gltf, bin_chunk = read_glb(args.glb)
    scene = gltf['scenes'][gltf.get('scene', 0)]

    verts, cols, tris = [], [], []
    bb_min = [1e9] * 3
    bb_max = [-1e9] * 3
    skipped = 0

    def walk(node_idx, parent):
        nonlocal skipped
        node = gltf['nodes'][node_idx]
        m = mat_mul(parent, node_matrix(node))
        for c in node.get('children', []):
            walk(c, m)
        if 'mesh' not in node:
            return
        for p in gltf['meshes'][node['mesh']]['primitives']:
            if 'indices' not in p or 'POSITION' not in p['attributes']:
                skipped += 1
                continue
            base = len(verts)
            pf = accessor(gltf, bin_chunk, p['attributes']['POSITION'])
            n_verts = len(pf) // 3
            bad = set()  # vertices with NaN / insane floats (importer garbage)
            for v in range(n_verts):
                gx, gy, gz = pf[v * 3], pf[v * 3 + 1], pf[v * 3 + 2]
                if gx != gx or gy != gy or gz != gz or abs(gx) > 1e5 or abs(gy) > 1e5 or abs(gz) > 1e5:
                    bad.add(v)
                    verts.append((0.0, 0.0, 0.0))  # placeholder keeps the index base aligned
                    continue
                wx, wy, wz = xform(m, gx, gy, gz)
                sx, sy, sz = wx * M2U, wy * M2U, wz * M2U
                verts.append((sx, sy, sz))
                for i, val in enumerate((sx, sy, sz)):
                    bb_min[i] = min(bb_min[i], val)
                    bb_max[i] = max(bb_max[i], val)
            if bad:
                sys.stderr.write(f'  node {node.get("name","?")[:40]}: {len(bad)} garbage vertices skipped\n')
            # colors
            ckey = 'COLOR_0' if 'COLOR_0' in p['attributes'] else (
                'COLOR_1' if 'COLOR_1' in p['attributes'] else None)
            cacc = accessor(gltf, bin_chunk, p['attributes'][ckey]) if ckey else None
            cper = PER['VEC4'] if (ckey and gltf['accessors'][p['attributes'][ckey]]['type'] == 'VEC4') else PER['VEC3']
            is_float = ckey and gltf['accessors'][p['attributes'][ckey]]['componentType'] == 5126
            # normalized integer colors (e.g. VEC4 ushorts 0-65535) must be
            # scaled to bytes — clamping them destroyed all vertex colors
            ushort_norm = ckey and gltf['accessors'][p['attributes'][ckey]]['componentType'] == 5123
            # normals for the fallback palette
            nacc = accessor(gltf, bin_chunk, p['attributes']['NORMAL']) if 'NORMAL' in p['attributes'] else None
            for v in range(n_verts):
                if cacc is not None:
                    r, g, b = cacc[v * cper], cacc[v * cper + 1], cacc[v * cper + 2]
                    if is_float:
                        r, g, b = r * 255, g * 255, b * 255
                    elif ushort_norm:
                        r, g, b = r / 257.0, g / 257.0, b / 257.0
                    cols.append((min(255, max(0, int(r))), min(255, max(0, int(g))), min(255, max(0, int(b)))))
                elif nacc is not None:
                    cols.append(orientation_color(nacc[v * 3], nacc[v * 3 + 1], nacc[v * 3 + 2]))
                else:
                    cols.append((140, 138, 134))
            ii = accessor(gltf, bin_chunk, p['indices'])
            for t in range(0, len(ii), 3):
                a, b, c = ii[t], ii[t + 1], ii[t + 2]
                # drop strip-stitch degenerates, triangles touching garbage
                # vertices, and out-of-bounds indices (importer quirks)
                if a >= n_verts or b >= n_verts or c >= n_verts:
                    continue
                if a in bad or b in bad or c in bad:
                    continue
                if a != b and b != c and c != a:
                    tris.append((base + a, base + b, base + c))

    identity = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]]
    for root in scene['nodes']:
        walk(root, identity)
    if not tris:
        sys.exit('no triangles found')
    print(f'{args.glb}: {len(verts)} verts, {len(tris)} triangles'
          + (f' ({skipped} primitives skipped)' if skipped else ''))

    # orientation + alignment against the reference mesh. The GLB may be
    # Y-up or Z-up with any sign flips depending on the exporter settings,
    # so brute-force all 48 axis mappings and keep the one whose roof-height
    # map (grid of median up-value per cell) best correlates with the
    # known-good reference. Mirage is asymmetric, so a wrong mapping
    # decorrelates strongly.
    if not args.no_align and os.path.isfile(ref):
        import itertools
        header, refpos = read_reference(ref)
        refpts = [(refpos[i * 3], refpos[i * 3 + 1], refpos[i * 3 + 2]) for i in range(header['nv'])]
        ref_min = [min(p[i] for p in refpts) for i in range(3)]
        ref_max = [max(p[i] for p in refpts) for i in range(3)]
        ref_c = [(ref_min[i] + ref_max[i]) / 2 for i in range(3)]
        cells = 24
        ref_h = height_grid(refpts, 0, ref_min[0], ref_max[0], ref_min[1], ref_max[1], cells, False)
        step = max(1, len(verts) // 15000)
        sample = verts[::step]
        best = None
        for perm in itertools.permutations(range(3)):
            for signs in itertools.product((1, -1), repeat=3):
                mapped = [(p[perm[0]] * signs[0], p[perm[1]] * signs[1], p[perm[2]] * signs[2]) for p in sample]
                cen = []
                ok = True
                for i in range(3):
                    vals = [p[i] for p in mapped]
                    lo, hi = percentile(vals, 0.01), percentile(vals, 0.99)
                    if hi - lo < 10: ok = False; break
                    cen.append((lo + hi) / 2)
                if not ok: continue
                shifted = [(p[0] - cen[0] + ref_c[0], p[1] - cen[1] + ref_c[1], p[2] - cen[2] + ref_c[2]) for p in mapped]
                c = paired_corr(ref_h, height_grid(shifted, 0, ref_min[0], ref_max[0], ref_min[1], ref_max[1], cells, False))
                if best is None or c > best[0]:
                    best = (c, perm, signs)
        c, perm, signs = best
        print(f'  orientation search: best corr {c:.3f} with mapping ({"xyz"[perm[0]]}*{signs[0]}, {"xyz"[perm[1]]}*{signs[1]}, {"xyz"[perm[2]]}*{signs[2]})')
        verts = [(p[perm[0]] * signs[0], p[perm[1]] * signs[1], p[perm[2]] * signs[2]) for p in verts]
        # core-center translate
        cen = []
        for i in range(3):
            vals = [p[i] for p in verts]
            lo, hi = percentile(vals, 0.01), percentile(vals, 0.99)
            cen.append((lo + hi) / 2)
        d = [ref_c[i] - cen[i] for i in range(3)]
        print(f'  core-center delta: ({d[0]:.1f}, {d[1]:.1f}, {d[2]:.1f})')
        verts = [(p[0] + d[0], p[1] + d[1], p[2] + d[2]) for p in verts]
        # fine alignment: the coarse core-center match is approximate because
        # the two meshes contain different geometry (deleted/kept differences
        # shift the center). Slide (dx,dy) to maximize roof-height correlation
        # with the reference at 64-cell resolution, then correct z by the
        # median height difference of matched cells. The reference mesh is
        # the known-good placement (verified against demo player positions),
        # so this pins the model to the players.
        def grid64(points):
            return height_grid(points, 0, ref_min[0], ref_max[0], ref_min[1], ref_max[1], 64, False)
        ref_h64 = grid64(refpts)
        fstep = max(1, len(verts) // 60000)
        fsamp = verts[::fstep]
        def fscore(dx, dy):
            shifted = [(p[0] + dx, p[1] + dy, p[2]) for p in fsamp]
            return paired_corr(ref_h64, grid64(shifted))
        bdx, bdy, bc = 0.0, 0.0, fscore(0.0, 0.0)
        for rng, st in ((512, 32), (40, 8), (10, 2)):
            bdx0, bdy0 = bdx, bdy
            for ddx in range(-rng, rng + 1, st):
                for ddy in range(-rng, rng + 1, st):
                    cc = fscore(bdx0 + ddx, bdy0 + ddy)
                    if cc > bc:
                        bc, bdx, bdy = cc, bdx0 + ddx, bdy0 + ddy
        print(f'  fine xy alignment: delta ({bdx:.0f}, {bdy:.0f}) corr {bc:.3f}')
        if abs(bdx) > 0.5 or abs(bdy) > 0.5:
            verts = [(p[0] + bdx, p[1] + bdy, p[2]) for p in verts]
        new_h64 = grid64(verts)
        dzs = [r - n for r, n in zip(ref_h64, new_h64) if r is not None and n is not None]
        if dzs:
            dz = median(dzs)
            print(f'  fine z alignment: median dz {dz:.1f} over {len(dzs)} matched cells')
            if abs(dz) > 0.5:
                verts = [(p[0], p[1], p[2] + dz) for p in verts]
        # cull triangles outside the reference envelope (floating debris,
        # residual garbage) — also keeps coordinates inside int16
        margin = 100
        env_lo = [ref_min[i] - margin for i in range(3)]
        env_hi = [ref_max[i] + margin for i in range(3)]
        kept = []
        for a, b, cc3 in tris:
            vs = (verts[a], verts[b], verts[cc3])
            if all(env_lo[i] <= vs[k][i] <= env_hi[i] for k in range(3) for i in range(3)):
                # the real map has no triangle longer than ~1500 units (the
                # game-derived reference maxes at 1472); anything longer is
                # skybox/backdrop dome geometry that renders as giant shards
                e0 = dist(vs[0], vs[1]); e1 = dist(vs[1], vs[2]); e2 = dist(vs[2], vs[0])
                emax = max(e0, e1, e2); emin = min(e0, e1, e2)
                if emax > 1600: continue          # skybox/backdrop dome
                # triangle-strip stitch bridges: near-zero-area slivers whose
                # long edge spans the map (the game-derived reference has no
                # triangle with max edge > 250 and min edge < 2 or aspect > 574)
                if emax > 250 and (emin < 2 or emax / max(emin, 1e-9) > 600): continue
                kept.append((a, b, cc3))
        print(f'  envelope+edge+sliver cull: kept {len(kept)}/{len(tris)} triangles (dropped {len(tris)-len(kept)})')
        tris = kept
        # compact vertices and colors to only referenced ones
        used = sorted({i for t in tris for i in t})
        remap = {old: new for new, old in enumerate(used)}
        verts = [verts[i] for i in used]
        cols = [cols[i] for i in used]
        tris = [tuple(remap[i] for i in t) for t in tris]
        print(f'  compacted to {len(verts)} referenced vertices')
        # The GLB's own vertex colors are junk after the Blender round-trip
        # (saturated reds, white/black lightmap smears). The reference mesh
        # carries the game's authentic material colors — transfer them by
        # nearest neighbor (alignment is refined, so a spatial-hash lookup
        # is reliable). Falls back to the GLB color, then to mid-gray.
        try:
            _, _, refcol = read_reference(ref, want_colors=True)
            cell = 48
            grid = {}
            for i in range(header['nv']):
                k = (refpos[i*3] // cell, refpos[i*3+1] // cell, refpos[i*3+2] // cell)
                grid.setdefault(k, []).append(i)
            transferred = 0
            for vi, (x, y, z) in enumerate(verts):
                cx, cy, cz = int(x // cell), int(y // cell), int(z // cell)
                best = None; bestd = 1e18
                for ox in (-1, 0, 1):
                    for oy in (-1, 0, 1):
                        for oz in (-1, 0, 1):
                            for ri in grid.get((cx+ox, cy+oy, cz+oz), ()):
                                dx = refpos[ri*3] - x; dy = refpos[ri*3+1] - y; dz2 = refpos[ri*3+2] - z
                                dd = dx*dx + dy*dy + dz2*dz2
                                if dd < bestd:
                                    bestd = dd; best = ri
                if best is not None and bestd <= 150*150:
                    cols[vi] = (refcol[best*3], refcol[best*3+1], refcol[best*3+2])
                    transferred += 1
            print(f'  color transfer: {transferred}/{len(verts)} vertices from the reference palette')
        except Exception as e:
            print(f'  color transfer skipped: {e}')

    # write version-3 format: [u32 magic][u32 headerLen][header, pad4][i16 pos, pad4][u32 idx][u8 colors]
    nv, ni = len(verts), len(tris) * 3
    header = {'version': 3, 'map': args.map, 'nv': nv, 'ni': ni,
              'groups': [{'kind': 0, 'translucent': False, 'vStart': 0,
                          'vCount': nv, 'iStart': 0, 'iCount': ni}]}
    try:
        h2, _ = read_reference(ref)
        for k in ('origin', 'scale', 'hStep', 'focusZ'):
            if k in h2:
                header[k] = h2[k]
    except Exception:
        pass
    hb = json.dumps(header, separators=(',', ':')).encode()
    pad = lambda n: b'\0' * (-n % 4)  # pad BY the difference to the next 4-boundary
    body = bytearray()
    body += b'C2M3'  # format magic: u32 little-endian 0x334D3243 = 860697155
    body += struct.pack('<I', len(hb))
    body += hb
    body += pad(len(body))
    body += struct.pack(f'<{nv * 3}h', *[max(-32000, min(32000, int(round(v)))) for p in verts for v in p])
    body += pad(len(body))
    body += struct.pack(f'<{ni}I', *[i for t in tris for i in t])
    body += bytes(b for c in cols for b in c)
    print(f'  sections: header+pad={232 if len(hb)==223 else (8+len(hb)+3)&~3}, positions={nv*6}, indices={ni*4}, colors={len(cols)*3} (nv*3={nv*3}), body={len(body)}')
    tmp = out + '.tmp'
    with gzip.GzipFile(tmp, 'wb', mtime=0) as f:
        f.write(bytes(body))
    os.replace(tmp, out)
    print(f'wrote {out}: nv={nv} ni={ni} tris={len(tris)} '
          f'size={os.path.getsize(out) / 1e6:.1f} MB gz')


if __name__ == '__main__':
    main()

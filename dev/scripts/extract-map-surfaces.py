#!/usr/bin/env python3
"""Extract CS2 physics-surface footstep data from the map export.

    python3 dev/scripts/extract-map-surfaces.py [<map> ...]

Input:  <export>/maps/<map>/world_physics.vmdl  (text KV3 model doc listing
        one PhysicsHullFile per collision hull, each with its surface_prop)
        + every referenced world_physics_hull*.dmx (binary DMX format 9)
Output: assets/maps/<map>.surfaces.bin.gz  (gzip):
          u32   magic 'CS2S'
          u32   header length
          JSON  {"version":2,"map":...,"surfaces":[names],"cellSize":64,
                  "minX":..,"minY":..,"cols":..,"rows":..}
        per non-empty cell (row-major over the grid):
          u16   cell index
          u16   level count
          (i16 ground z, u16 surface index) * level count   (ascending z)

Game units are Hammer units — the same space as the demo player
coordinates (x, y horizontal, z up). The grid is a ground heightfield
sampled at the cell centers (triangles interpolated barycentrically),
multi-level where floors stack (bridges, balconies). Footstep
resolution at runtime: cell lookup, pick the highest ground level at
or below the feet, then map surface -> CT_<Surface>/T_<Surface>/
Land_<Surface> soundevents in the viewer.

Only de_mirage, de_ancient and de_anubis ship a world_physics export;
for the other maps no surfaces file is written and the viewer falls
back to the default (concrete) footstep soundevents.
"""

import gzip
import json
import os
import re
import struct
import sys

EXPORT_ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/maps'
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'maps')
MAGIC = 0x53533253  # 'CS2S' little-endian


# ---------------------------------------------------------------------------
# binary DMX format 9 reader (source2.wiki/FileFormats/dmx)
# ---------------------------------------------------------------------------

class DmxElement:
    __slots__ = ('type', 'name', 'attrs')

    def __init__(self, type_, name):
        self.type = type_
        self.name = name
        self.attrs = {}


class BinaryDmx:
    """Minimal binary 9 reader: enough for model docs (no prefix elements)."""

    def __init__(self, data: bytes):
        end = data.index(b'\n\0')
        header = data[:end].decode('ascii')
        m = re.search(r'encoding binary_seqids (\d+)|encoding binary (\d+)', header)
        if not m:
            raise ValueError('not a binary DMX: %r' % header[:60])
        self.version = int(m.group(1) or m.group(2))
        self.data = data
        self.pos = end + 2
        self.strings: list[str] = []
        self.elements: list[DmxElement] = []
        self._read()

    # -- primitives ---------------------------------------------------------
    def u8(self) -> int:
        v = self.data[self.pos]
        self.pos += 1
        return v

    def i32(self) -> int:
        v = struct.unpack_from('<i', self.data, self.pos)[0]
        self.pos += 4
        return v

    def f32(self) -> float:
        v = struct.unpack_from('<f', self.data, self.pos)[0]
        self.pos += 4
        return v

    def string(self) -> str:
        end = self.data.index(b'\0', self.pos)
        s = self.data[self.pos:end].decode('utf-8', 'replace')
        self.pos = end + 1
        return s

    def sref(self) -> str:
        return self.strings[self.i32()]

    # -- attribute values ---------------------------------------------------
    def value(self, type_id: int):
        if type_id == 1:  # element
            idx = self.i32()
            if idx == -1:
                return None
            if idx == -2:  # external/stub reference: skip inline guid string
                self.string()
                return None
            return self.elements[idx]
        if type_id == 2:
            return self.i32()
        if type_id == 3:
            return self.f32()
        if type_id == 4:
            v = self.u8()
            return v != 0
        if type_id == 5:
            return self.sref()
        if type_id == 6:  # binary blob
            n = self.i32()
            v = self.data[self.pos:self.pos + n]
            self.pos += n
            return v
        if type_id == 7:  # time
            return self.i32()
        if type_id == 8:  # color
            self.pos += 4
            return None
        if type_id == 9:
            v = (self.f32(), self.f32())
            return v
        if type_id in (10, 12):  # vector3 / qangle
            v = (self.f32(), self.f32(), self.f32())
            return v
        if type_id in (11, 13):  # vector4 / quaternion
            self.pos += 16
            return None
        if type_id == 14:  # matrix
            self.pos += 64
            return None
        if type_id == 15:  # uint64
            v = struct.unpack_from('<Q', self.data, self.pos)[0]
            self.pos += 8
            return v
        if type_id == 16:  # uint8
            return self.u8()
        raise ValueError('unsupported attribute type %d' % type_id)

    # -- structure ----------------------------------------------------------
    def _read(self):
        if self.version >= 9:
            for _ in range(self.i32()):  # prefix elements (skipped)
                for _ in range(self.i32()):
                    self.string()
                    t = self.u8()
                    self.value(t)
        n_strings = self.i32()
        self.strings = [self.string() for _ in range(n_strings)]
        n_elements = self.i32()
        headers = []
        for _ in range(n_elements):
            type_ = self.sref()
            name = self.sref()
            self.pos += 16  # guid
            headers.append((type_, name))
        # Bodies may reference later elements (forward refs), so pre-create
        # the whole list before reading attributes.
        self.elements = [DmxElement(t, n) for t, n in headers]
        for el in self.elements:
            for _ in range(self.i32()):
                attr_name = self.sref()
                t = self.u8()
                if t >= 33:  # array of (t - 32)
                    inner = t - 32
                    if inner == 1:  # element array: inline sub-elements
                        n = self.i32()
                        vals = []
                        for _ in range(n):
                            idx = self.i32()
                            if idx == -2:  # external/stub reference
                                self.string()
                                idx = None
                            vals.append(self.elements[idx] if idx is not None and idx >= 0 else None)
                        el.attrs[attr_name] = vals
                    elif inner == 5:  # string array: inline strings
                        el.attrs[attr_name] = [self.string() for _ in range(self.i32())]
                    else:
                        el.attrs[attr_name] = [self.value(inner) for _ in range(self.i32())]
                else:
                    el.attrs[attr_name] = self.value(t)

def hull_faces(path: str):
    """Return (vertices, face_indices) of a world_physics_hull*.dmx."""
    dmx = BinaryDmx(open(path, 'rb').read())
    verts = None
    faces = None
    for el in dmx.elements:
        if el.type == 'DmeVertexData':
            pos = el.attrs.get('position$0')
            idx = el.attrs.get('position$0Indices')
            if pos and idx:
                # position$0Indices are flat float indices into the vec3 array
                # (S2V writes 0..3n-1 in order); vertex k = pos[idx[k] // 3].
                verts = [pos[i // 3] for i in idx]
        elif el.type == 'DmeFaceSet':
            faces = el.attrs.get('faces')
    if verts is None or not faces:
        return None
    return verts, faces


def triangulate(verts, faces):
    """Fan-triangulate a DmeFaceSet (vertex indices separated by -1)."""
    tris = []
    start = None
    prev = None
    for i in faces:
        if i < 0:
            start = prev = None
            continue
        if start is None:
            start = i
        elif prev is not None:
            tris.append((start, prev, i))
        prev = i
    return [(a, b, c) for a, b, c in tris if len({a, b, c}) == 3]


# ---------------------------------------------------------------------------
# world_physics.vmdl (text KV3) -> (hull file, surface prop) list
# ---------------------------------------------------------------------------

def hull_props(vmdl_path: str):
    text = open(vmdl_path, encoding='utf-8', errors='replace').read()
    out = []
    for m in re.finditer(r'_class = "PhysicsHullFile"\s*filename = "([^"]*)"\s*'
                         r'parent_bone = "[^"]*"\s*surface_prop = "([^"]*)"', text):
        out.append((m.group(1), m.group(2)))
    return out


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

# Collision tags that mark non-walkable volumes (clip brushes, sky, camera
# blockers); their surface would never be stood on, so skip them.
SKIP_TAGS = {'navclip', 'playerclip', 'npcclip', 'csgo_grenadeclip', 'sky', 'window'}


def phys_face_sets(path: str):
    """Yield (surface_prop, verts, faces) for each walkable faceset of an
    aggregated world_physics_phys*.dmx. The faceset material encodes the CS2
    surface property as '<tags$><prop>' (e.g. '$concrete', 'navclip$default')."""
    dmx = BinaryDmx(open(path, 'rb').read())
    verts = None
    for el in dmx.elements:
        if el.type == 'DmeVertexData' and el.attrs.get('position$0'):
            pos = el.attrs['position$0']
            idx = el.attrs.get('position$0Indices')
            # faces index the INDICES array (flat float offsets); the effective
            # vertex list is position$0[idx[k] // 3]
            verts = [pos[i // 3] for i in idx] if idx else pos
        elif el.type == 'DmeFaceSet' and verts:
            mat = el.attrs.get('material')
            mtl = mat.attrs.get('mtlName', '') if mat else ''
            tags, _, prop = mtl.rpartition('$')
            prop = prop or 'default'
            if tags and any(t in SKIP_TAGS for t in re.split(r'[+\s]', tags)):
                continue
            faces = el.attrs.get('faces')
            if not faces:
                continue
            yield prop, verts, faces


def main():
    maps = sys.argv[1:] or sorted(os.listdir(EXPORT_ROOT))
    os.makedirs(OUT_DIR, exist_ok=True)
    for map_ in maps:
        map_dir = os.path.join(EXPORT_ROOT, map_)
        phys_files = sorted(
            os.path.join(map_dir, f) for f in os.listdir(map_dir)
            if f.startswith('world_physics_phys') and f.endswith('.dmx'))
        pieces = []  # (surface_prop, verts, faces)
        if phys_files:
            # Aggregated world collision: every faceset carries its surface
            # property. This is the complete walkable surface set.
            for path in phys_files:
                for prop, verts, faces in phys_face_sets(path):
                    pieces.append((prop, verts, faces))
            print(f'[surf] {map_}: {len(phys_files)} aggregated phys meshes, '
                  f'{len(pieces)} walkable facesets')
        else:
            # Fallback: per-hull world_physics.vmdl + world_physics_hullN.dmx
            vmdl = os.path.join(map_dir, 'world_physics.vmdl')
            if not os.path.exists(vmdl):
                print(f'[skip] {map_}: no physics export')
                continue
            for rel, prop in hull_props(vmdl):
                path = os.path.join(map_dir, os.path.basename(rel))
                if not os.path.exists(path):
                    continue
                hf = hull_faces(path)
                if hf is None:
                    continue
                pieces.append((prop, hf[0], hf[1]))
            print(f'[surf] {map_}: {len(pieces)} per-hull facesets (vmdl)')

        surfaces: dict[str, int] = {}
        skipped = 0
        tris_all = []  # (x0,y0,z0, x1,y1,z1, x2,y2,z2, surfIdx)
        for prop, verts, faces in pieces:
            tris = triangulate(verts, faces)
            if not tris:
                skipped += 1
                continue
            if prop not in surfaces:
                surfaces[prop] = len(surfaces)
            s = surfaces[prop]
            for a, b, c in tris:
                p0, p1, p2 = verts[a], verts[b], verts[c]
                tris_all.append((p0[0], p0[1], p0[2], p1[0], p1[1], p1[2],
                                 p2[0], p2[1], p2[2], s))
        if skipped:
            print(f'[surf] {map_}: skipped {skipped} unreadable/empty hulls')

        names = sorted(surfaces, key=surfaces.get)
        remap = {surfaces[name]: i for i, name in enumerate(names)}
        tris_all = [(t[0], t[1], t[2], t[3], t[4], t[5], t[6], t[7], t[8], remap[t[9]])
                    for t in tris_all]

        # Rasterize into a ground heightfield: for every 64u grid cell the
        # triangle covering its center contributes a (z, surface) level;
        # stacked floors produce multiple levels per cell.
        CELL = 64
        xs = [t[0] for t in tris_all] + [t[3] for t in tris_all] + [t[6] for t in tris_all]
        ys = [t[1] for t in tris_all] + [t[4] for t in tris_all] + [t[7] for t in tris_all]
        min_x, min_y = int(min(xs)) - CELL, int(min(ys)) - CELL
        max_x, max_y = int(max(xs)) + CELL, int(max(ys)) + CELL
        cols = (max_x - min_x) // CELL + 1
        rows = (max_y - min_y) // CELL + 1
        cells: dict[int, list] = {}
        for t in tris_all:
            x0, y0, z0, x1, y1, z1, x2, y2, z2, s = t
            det = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
            if abs(det) < 1e-9:
                continue
            lo_i = (int(min(x0, x1, x2)) - min_x) // CELL
            hi_i = (int(max(x0, x1, x2)) - min_x) // CELL
            lo_j = (int(min(y0, y1, y2)) - min_y) // CELL
            hi_j = (int(max(y0, y1, y2)) - min_y) // CELL
            for j in range(lo_j, hi_j + 1):
                cy = min_y + j * CELL + CELL // 2
                for i in range(lo_i, hi_i + 1):
                    cx = min_x + i * CELL + CELL // 2
                    w0 = ((y1 - y2) * (cx - x2) + (x2 - x1) * (cy - y2)) / det
                    if w0 < 0 or w0 > 1:
                        continue
                    w1 = ((y2 - y0) * (cx - x2) + (x0 - x2) * (cy - y2)) / det
                    if w1 < 0 or w0 + w1 > 1:
                        continue
                    z = round(z0 * w0 + z1 * w1 + z2 * (1 - w0 - w1))
                    key = j * cols + i
                    lv = cells.get(key)
                    if lv is None:
                        cells[key] = lv = []
                    for k, (zold, sold) in enumerate(lv):
                        if abs(zold - z) <= 2:
                            break
                    else:
                        lv.append((z, s))
        for lv in cells.values():
            lv.sort()

        body = bytearray()
        body += struct.pack('<I', MAGIC)
        header = json.dumps({'version': 2, 'map': map_, 'surfaces': names, 'cellSize': CELL,
                             'minX': min_x, 'minY': min_y, 'cols': cols, 'rows': rows},
                            separators=(',', ':')).encode()
        body += struct.pack('<I', len(header))
        body += header
        for key in sorted(cells):
            lv = cells[key]
            body += struct.pack('<HH', key, len(lv))
            body += struct.pack('<' + 'hH' * len(lv), *[c for pair in lv for c in pair])
        out = os.path.join(OUT_DIR, f'{map_}.surfaces.bin.gz')
        with gzip.GzipFile(out, 'wb', compresslevel=9, mtime=0) as f:
            f.write(body)
        print(f'[surf] {map_} -> {out}: {len(cells)} cells, {len(tris_all)} tris, '
              f'{len(names)} surfaces, {os.path.getsize(out) / 1e3:.0f} KB')


if __name__ == '__main__':
    main()

import sys, os, glob
import numpy as np
from PIL import Image
import OpenEXR

def read_exr(path):
    f = OpenEXR.File(path)
    part = f.parts[0]
    ch = part.channels
    if 'RGBA' in ch:
        a = np.array(ch['RGBA'].pixels, dtype=np.float32)
        return a[..., :3]
    keys = list(ch.keys())
    def get(name):
        return np.array(ch[name].pixels, dtype=np.float32)
    if all(k in ch for k in ('R','G','B')):
        return np.stack([get('R'), get('G'), get('B')], axis=-1)
    y = get(keys[0]); return np.repeat(y[..., None], 3, axis=-1)

def tonemap(rgb, target_p95=0.55):
    lum = 0.2126*rgb[...,0] + 0.7152*rgb[...,1] + 0.0722*rgb[...,2]
    p = np.percentile(lum, 95.0)
    expo = (target_p95 / max(p, 1e-5))
    x = np.clip(rgb * expo, 0, None)
    # filmic-ish rolloff: linear up to 0.6, soft shoulder to 1.0
    y = 1.0 - np.exp(-x * 1.35)
    srgb = np.where(y <= 0.0031308, y*12.92, 1.055*np.power(np.clip(y,0,1), 1/2.4) - 0.055)
    return np.clip(srgb, 0, 1), expo, p

def cube_to_equirect(faces, W):
    # faces: dict order rt,lf,up,dn,ft,bk as arrays HxWx3 float
    H = W // 2
    out = np.zeros((H, W, 3), dtype=np.float32)
    for j in range(H):
        lat = (0.5 - (j + 0.5) / H) * np.pi
        for i in range(W):
            lon = ((i + 0.5) / W - 0.5) * 2 * np.pi
            dx = np.cos(lat) * np.sin(lon); dy = np.sin(lat); dz = -np.cos(lat) * np.cos(lon)
            ax = np.abs(dx); ay = np.abs(dy); az = np.abs(dz)
            if ax >= ay and ax >= az:
                u = dz / ax; v = dy / ax; face = faces['rt'] if dx > 0 else faces['lf']
            elif ay >= ax and ay >= az:
                u = dx / ay; v = dz / ay; face = faces['up'] if dy > 0 else faces['dn']
            else:
                u = dx / az; v = dy / az; face = faces['ft'] if dz > 0 else faces['bk']
            fh, fw, _ = face.shape
            px = int(np.clip((u*0.5+0.5)*(fw-1), 0, fw-1))
            py = int(np.clip((0.5-v*0.5)*(fh-1), 0, fh-1))
            out[j, i] = face[py, px]
    return out

JOBS = [
  ('de_dust2',  'exr', '/tmp/sky/materials/skybox/sky_de_dust2.exr'),
  ('de_mirage', 'exr', '/tmp/sky/materials/skybox/sky_de_mirage.exr'),
  ('de_nuke',   'exr', '/tmp/sky/materials/skybox/sky_de_nuke.exr'),
  ('de_anubis', 'exr', '/tmp/sky/materials/skybox/sky_de_annubis.exr'),
  ('de_inferno','exr', '/tmp/sky/materials/de_inferno/skybox/inferno_sky_01.exr'),
  ('de_ancient','exr', '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/materials/skybox/jungle_cube.exr'),
  ('de_cache',  'cube','/tmp/sky/materials/skybox/sky_csgo_cloudy01_cube_pfm_f9a0b177'),
]

out_dir = '/home/r3try/Data/BACKUP/cs2-dv/assets/maps'
for name, kind, path in JOBS:
    try:
        if kind == 'exr':
            rgb = read_exr(path)
        else:
            faces = {}
            for k in ('rt','lf','up','dn','ft','bk'):
                im = Image.open(path + '_' + k + '.png').convert('RGB')
                # sRGB 8-bit already; linearise for the same tonemap path
                a = np.asarray(im, dtype=np.float32)/255.0
                faces[k] = np.where(a <= 0.04045, a/12.92, ((a+0.055)/1.055)**2.4)
            rgb = cube_to_equirect(faces, 512)
        srgb, expo, p95 = tonemap(rgb)
        img = Image.fromarray((srgb*255+0.5).astype(np.uint8), 'RGB')
        img = img.resize((2048, 1024), Image.LANCZOS)
        outp = os.path.join(out_dir, name + '.sky.webp')
        img.save(outp, 'WEBP', quality=86, method=6)
        arr = np.asarray(img, dtype=np.float32)/255.0
        print(f'{name}: {outp} expo={expo:.4f} p95={p95:.3f} mean={arr.mean():.3f} p99={np.percentile(arr,99):.3f} -> {os.path.getsize(outp)//1024}KB')
    except Exception as e:
        print(f'{name}: FAILED {type(e).__name__}: {e}')
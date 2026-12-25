#!/usr/bin/env python3
"""Generate 1:1 CS2 audio manifests from the already-decompiled text KV3 in
/home/r3try/Data/BACKUP/cs2_files/cs2_files_export/.

Outputs (assets/audio/):
  anim-events.json   <modelFile>.glb -> <clipName> -> {numFrames,fps,duration,
                     events:[{frame,cycle,soundevent}] sorted by frame}
                     Clips are named exactly like the packed assets/models/*.glb
                     animations (pack-viewmodel.mjs normalizeClipName rules) and
                     frame timings come from the .vnmclip event tracks. The gltf
                     sidecar animation length (identical to the packed GLB clip)
                     gives duration; CS2 viewmodel clips sample at 30 fps, so
                     numFrames = round(duration*30)+1 and
                     cycle = frame / (duration*30) == action.time / clip.duration.
  soundevents.json   pruned soundevent database: every event referenced by
                     anim-events.json, every weapons.vdata WEAPON_SOUND_* event,
                     plus grenade/c4/player/footstep/world/physics events and
                     any child soundevents they reference. Keyed by raw
                     soundevent name; a 'weapons' index maps the app's parser
                     labels (viewmodel.ts) to their soundevents.

Usage:
  python3 dev/scripts/extract-cs2-audio.py               # rebuild both manifests
  python3 dev/scripts/extract-cs2-audio.py --copy-missing # copy audio files referenced
                            # by soundevents.json but missing from assets/sounds/

No app code is touched; source2viewer is NOT invoked (text files only).
"""
import json
import os
import re
import sys

ROOT = '/home/r3try/Data/BACKUP/cs2_files/cs2_files_export'
OUT_DIR = '/home/r3try/Data/BACKUP/cs2-dv/assets/audio'
ASSETS_SOUNDS = '/home/r3try/Data/BACKUP/cs2-dv/assets/sounds'
ANIMS = os.path.join(ROOT, 'animation', 'anims', 'viewmodel')
FPS = 30.0

# ---------------------------------------------------------------- KV3 parser

class KV3:
    """Minimal text-KV3 reader: objects {k = v, ...}, arrays [ ... ],
    strings, numbers, bools, identifiers, and tagged refs
    (soundevent:"X" / resource:"X" / resource_name:"X" -> Tagged)."""

    def __init__(self, text):
        self.t = text
        self.i = 0
        self.n = len(text)

    def error(self, msg):
        line = self.t.count('\n', 0, self.i) + 1
        raise ValueError(f'KV3 parse error line {line}: {msg}')

    def ws(self):
        while self.i < self.n:
            c = self.t[self.i]
            if c in ' \t\r\n':
                self.i += 1
            elif self.t.startswith('<!--', self.i):
                j = self.t.find('-->', self.i)
                self.i = self.n if j < 0 else j + 3
            elif self.t.startswith('//', self.i):
                j = self.t.find('\n', self.i)
                self.i = self.n if j < 0 else j + 1
            else:
                return

    def parse(self):
        self.ws()
        v = self.value()
        return v

    def value(self):
        self.ws()
        if self.i >= self.n:
            self.error('unexpected EOF')
        c = self.t[self.i]
        if c == '{':
            return self.object()
        if c == '[':
            return self.array()
        if c == '#':  # #[ ... ] binary blob (ignored as raw text)
            j = self.t.find('[', self.i)
            if j < 0:
                self.error('bad blob')
            self.i = j
            self.array()
            return None
        if c == '"':
            return self.string()
        if self.t.startswith('true', self.i):
            self.i += 4
            return True
        if self.t.startswith('false', self.i):
            self.i += 5
            return False
        m = re.match(r'[-+0-9.eE]+', self.t[self.i:])
        if m:
            s = m.group(0)
            self.i += len(s)
            try:
                return int(s)
            except ValueError:
                return float(s)
        # identifier / tagged ref
        m = re.match(r'[A-Za-z_][A-Za-z0-9_.]*', self.t[self.i:])
        if m:
            word = m.group(0)
            self.i += len(word)
            if word in ('resource', 'resource_name', 'soundevent') and self.i < self.n and self.t[self.i] == ':':
                self.i += 1
                s = self.string()
                return {'@ref': word, 'v': s}
            return word
        self.error(f'unexpected char {c!r}')

    def string(self):
        j = self.i + 1
        out = []
        while j < self.n:
            c = self.t[j]
            if c == '\\':
                out.append(self.t[j:j + 2])
                j += 2
                continue
            if c == '"':
                break
            out.append(c)
            j += 1
        if j >= self.n:
            self.error('unterminated string')
        self.i = j + 1
        raw = ''.join(out)
        return raw.encode('utf-8', 'replace').decode('unicode_escape') if '\\' in raw else raw

    def object(self):
        self.i += 1  # {
        obj = {}
        while True:
            self.ws()
            if self.i >= self.n:
                self.error('unterminated object')
            if self.t[self.i] == '}':
                self.i += 1
                return obj
            # key: bare word (dots/dashes allowed) or quoted string
            if self.t[self.i] == '"':
                key = self.string()
            else:
                m = re.match(r'[^=\s]+', self.t[self.i:])
                key = m.group(0)
                self.i += len(key)
            self.ws()
            if self.i >= self.n or self.t[self.i] != '=':
                self.error(f'expected = after key {key!r}')
            self.i += 1
            obj[key] = self.value()
            self.ws()
            if self.i < self.n and self.t[self.i] == ',':
                self.i += 1

    def array(self):
        self.i += 1  # [
        arr = []
        while True:
            self.ws()
            if self.i >= self.n:
                self.error('unterminated array')
            if self.t[self.i] == ']':
                self.i += 1
                return arr
            arr.append(self.value())
            self.ws()
            if self.i < self.n and self.t[self.i] == ',':
                self.i += 1


def kv3_load(path):
    with open(path, encoding='utf8', errors='replace') as f:
        return KV3(f.read()).parse()


def deref(v, default=None):
    if isinstance(v, dict) and '@ref' in v:
        return v['v']
    return default if v is None else v

# --------------------------------------------------- model / clip directory map
# Mirrors dev/scripts/pack-all-viewmodels.mjs exactly (same model file names).

CLIP_DIR = {
    'ak47': 'rifle/rifle_ak', 'aug': 'rifle/rifle_aug', 'awp': 'rifle/rifle_awp',
    'bizon': 'rifle/rifle_bizon', 'cz75a': 'pistol/pistol_cz75a',
    'deagle': 'pistol/pistol_deagle', 'elite': 'pistol/pistol_elite',
    'famas': 'rifle/rifle_famas', 'fiveseven': 'pistol/pistol_fiveseven',
    'g3sg1': 'rifle/rifle_g3sg1', 'galilar': 'rifle/rifle_galilar',
    'glock18': 'pistol/pistol_glock18', 'hkp2000': 'pistol/pistol_hkp2000',
    'm249': 'rifle/rifle_m249', 'm4a1_silencer': 'rifle/_default_rifle',
    'm4a4': 'rifle/rifle_m4a4', 'mac10': 'rifle/rifle_mac10',
    'mag7': 'rifle/rifle_mag7', 'mp5sd': 'rifle/rifle_mp5sd',
    'mp7': 'rifle/rifle_mp7', 'mp9': 'rifle/rifle_mp9',
    'negev': 'rifle/rifle_negev', 'nova': 'rifle/rifle_nova',
    'p250': 'pistol/pistol_p250', 'p90': 'rifle/rifle_p90',
    'revolver': 'pistol/pistol_revolver', 'sawedoff': 'rifle/rifle_sawedoff',
    'scar20': 'rifle/rifle_scar20', 'sg556': 'rifle/rifle_sg556',
    'ssg08': 'rifle/rifle_ssg08', 'taser': 'pistol/pistol_taser',
    'tec9': 'pistol/pistol_tec9', 'ump45': 'rifle/rifle_ump45',
    'usp_silencer': 'pistol/_default_pistol', 'xm1014': 'rifle/rifle_xm1014',
}
GRENADES = [
    ('grenade/grenade_hegrenade', 'hegrenade'),
    ('grenade/grenade_flashbang', 'flashbang'),
    ('grenade/grenade_smokegrenade', 'smokegrenade'),
    ('grenade/grenade_molotov', 'molotov'),
    ('grenade/grenade_incendiary', 'incendiary'),
    ('grenade/_default_grenade', 'decoy'),
    ('equipment/c4', 'c4'),
]
KNIVES = [
    'knife_bayonet', 'knife_bowie', 'knife_butterfly', 'knife_canis', 'knife_cord',
    'knife_css', 'knife_default_ct', 'knife_default_t', 'knife_falchion',
    'knife_flip', 'knife_gut', 'knife_karambit', 'knife_kukri', 'knife_m9',
    'knife_navaja', 'knife_outdoor', 'knife_push', 'knife_skeleton',
    'knife_stiletto', 'knife_tactical', 'knife_talon', 'knife_ursus',
]
KNIFE_CLIP_OVERRIDE = {'knife_default_ct': 'knife/_default_knife'}

MODELS = {}
for w, d in CLIP_DIR.items():
    MODELS[w + '.glb'] = os.path.join(ANIMS, d)
for d, g in GRENADES:
    MODELS[g + '.glb'] = os.path.join(ANIMS, d)
for k in KNIVES:
    d = KNIFE_CLIP_OVERRIDE.get(k, 'knife/' + k)
    MODELS[k + '.glb'] = os.path.join(ANIMS, d)

# ---------------------------------------------------------- clip name mapping
# Replicates pack-viewmodel.mjs normalizeClipName + model_' prefixing so the
# keys match the animations inside assets/models/*.glb.

PRI = [
    (re.compile(r'^shoot_left1|^shoot_right1|^shoot1'), 'shoot'),
    (re.compile(r'^reload_silent'), 'reload_silent'),
    (re.compile(r'^reload'), 'reload'),
    (re.compile(r'^idle(?=$|_|\d)'), 'idle'),
    (re.compile(r'^draw'), 'draw'),
    (re.compile(r'^lookat01'), 'inventory_inspect'),
    (re.compile(r'^dropped'), 'dropped'),
]


def normalize_clip_names(bases):
    """bases in the same order pack-viewmodel.mjs saw them (idle template
    first, then clip files in readdirSync order). Returns base -> GLB name."""
    used = set()
    out = {}
    # template idle first (idleFile = first /^idle[_.]/)
    order = [b for b in bases if re.match(r'^idle[_.]', b)]
    order += [b for b in bases if b not in order]
    for base in order:
        name = None
        for rex, norm in PRI:
            if rex.search(base):
                if norm in used:
                    name = base
                else:
                    used.add(norm)
                    name = norm
                break
        if name is None:
            name = base
        out[base] = name
    return out

# ------------------------------------------------------------- .gltf duration

def gltf_duration(path):
    """Longest animation input time of a .gltf (== packed GLB clip duration)."""
    with open(path, encoding='utf8', errors='replace') as f:
        g = json.load(f)
    best = 0.0
    for a in g.get('animations', []):
        for s in a.get('samplers', []):
            ai = g['accessors'][s['input']]
            if ai.get('max'):
                best = max(best, float(ai['max'][0]))
    return best


def glb_animation_durations(path):
    """{animation name: duration s} from a packed viewmodel .glb. The
    decompiled export's .gltf sidecars no longer exist, but the packed GLB
    carries the very same clips (pack-viewmodel.mjs built it from them), so
    durations — and therefore event cycles — stay identical."""
    import struct as _struct
    try:
        with open(path, 'rb') as f:
            data = f.read()
        if data[:4] != b'glTF':
            return {}
        json_len = _struct.unpack_from('<I', data, 12)[0]
        g = json.loads(data[20:20 + json_len])
    except (OSError, ValueError):
        return {}
    out = {}
    for a in g.get('animations', []):
        best = 0.0
        for s in a.get('samplers', []):
            ai = g['accessors'][s['input']]
            if ai.get('max'):
                best = max(best, float(ai['max'][0]))
        out[a.get('name', '')] = best
    return out

# --------------------------------------------------------- .vnmclip events

SOUND_CLASS = 'CNmClipDocEvent_Sound'


def clip_events(path):
    """[(frame, soundevent)] from the m_eventTracks sound class, sorted."""
    doc = kv3_load(path)
    evs = []
    for track in doc.get('m_eventTracks', []) or []:
        if track.get('m_eventClassName') != SOUND_CLASS:
            continue
        for e in track.get('m_events', []) or []:
            if e.get('_class') != SOUND_CLASS:
                continue
            name = e.get('m_name')
            start = e.get('m_flStartTime', 0.0)
            if name:
                evs.append((float(start), str(name)))
    evs.sort(key=lambda x: x[0])
    return evs

# ---------------------------------------------------------------- 1. anim-events

def build_anim_events():
    out = {}
    stats = {'models': 0, 'clips': 0, 'events': 0, 'soundevents': set()}
    assets_models = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'assets', 'models')
    for model, clips_dir in sorted(MODELS.items()):
        if not os.path.isdir(clips_dir):
            print(f'  !! no clip dir for {model}: {clips_dir}', file=sys.stderr)
            continue
        files = sorted(os.listdir(clips_dir))
        # Clip list from the .vnmclip files themselves; durations come from the
        # packed GLB (the decompiled .gltf sidecars are gone from the export).
        gltf_bases = [f[:-8] for f in files if f.endswith('.vnmclip')]
        vnm = {b: os.path.join(clips_dir, b + '.vnmclip') for b in gltf_bases}
        if not vnm:
            continue
        glb_dur = glb_animation_durations(os.path.join(assets_models, model))

        def dur_for(name, _glb=glb_dur):
            for key in (name, 'model_' + name):
                if _glb.get(key, 0.0) > 0:
                    return _glb[key]
            return 0.0
        names = normalize_clip_names(gltf_bases)
        clips = {}
        for base in gltf_bases:
            dur = dur_for(names[base])
            if dur <= 0:
                # Not present in the packed GLB -> never played at runtime.
                continue
            num_frames = round(dur * FPS) + 1 if dur > 0 else 1
            events = []
            if base in vnm:
                for frame, soundevent in clip_events(vnm[base]):
                    cycle = frame / (dur * FPS) if dur > 0 else 0.0
                    events.append({'frame': frame, 'cycle': round(cycle, 6),
                                   'soundevent': soundevent})
                    stats['soundevents'].add(soundevent)
            stats['events'] += len(events)
            clips[names[base]] = {
                'numFrames': num_frames,
                'fps': FPS,
                'duration': round(dur, 6),
                'events': events,
            }
            stats['clips'] += 1
        out[model] = clips
        stats['models'] += 1
    return out, stats

# --------------------------------------------------------- 2. weapons.vdata

VDATA_LABELS = {
    'weapon_ak47': 'AK-47', 'weapon_aug': 'AUG', 'weapon_awp': 'AWP',
    'weapon_bizon': 'PP-Bizon', 'weapon_cz75a': 'CZ75-Auto',
    'weapon_deagle': 'Deagle', 'weapon_elite': 'Dual Berettas',
    'weapon_famas': 'FAMAS', 'weapon_fiveseven': 'Five-SeveN',
    'weapon_g3sg1': 'G3SG1', 'weapon_galilar': 'Galil AR',
    'weapon_glock': 'Glock-18', 'weapon_hkp2000': 'P2000', 'weapon_m249': 'M249',
    'weapon_m4a1': 'M4A4', 'weapon_m4a1_silencer': 'M4A1-S',
    'weapon_mac10': 'MAC-10', 'weapon_mag7': 'MAG-7', 'weapon_mp5sd': 'MP5-SD',
    'weapon_mp7': 'MP7', 'weapon_mp9': 'MP9', 'weapon_negev': 'Negev',
    'weapon_nova': 'Nova', 'weapon_p250': 'P250', 'weapon_p90': 'P90',
    'weapon_revolver': 'R8 Revolver', 'weapon_sawedoff': 'Sawed-Off',
    'weapon_scar20': 'SCAR-20', 'weapon_sg556': 'SG 553',
    'weapon_ssg08': 'SSG 08', 'weapon_tec9': 'Tec-9',
    'weapon_taser': 'Zeus x27', 'weapon_ump45': 'UMP-45',
    'weapon_usp_silencer': 'USP-S', 'weapon_xm1014': 'XM1014',
    'weapon_hegrenade': 'HE', 'weapon_smokegrenade': 'Smoke',
    'weapon_flashbang': 'Flash', 'weapon_molotov': 'Molotov',
    'weapon_incgrenade': 'Molotov', 'weapon_decoy': 'Decoy', 'weapon_c4': 'C4',
    'weapon_knife': 'Faca', 'weapon_knife_t': 'Faca',
    'weapon_bayonet': 'Bayonet Knife', 'weapon_knife_bowie': 'Bowie Knife',
    'weapon_knife_butterfly': 'Butterfly Knife', 'weapon_knife_css': 'Classic Knife',
    'weapon_knife_falchion': 'Falchion Knife', 'weapon_knife_flip': 'Flip Knife',
    'weapon_knife_gut': 'Gut Knife', 'weapon_knife_karambit': 'Karambit',
    'weapon_knife_kukri': 'Kukri Knife', 'weapon_knife_m9_bayonet': 'M9 Bayonet',
    'weapon_knife_gypsy_jackknife': 'Navaja Knife',
    'weapon_knife_canis': 'Nomad Knife', 'weapon_knife_cord': 'Paracord Knife',
    'weapon_knife_push': 'Shadow Daggers',
    'weapon_knife_skeleton': 'Skeleton Knife',
    'weapon_knife_stiletto': 'Stiletto Knife',
    'weapon_knife_outdoor': 'Survival Knife',
    'weapon_knife_tactical': 'Huntsman Knife',
    'weapon_knife_widowmaker': 'Talon Knife', 'weapon_knife_ursus': 'Ursus Knife',
}


def build_weapon_index():
    """label -> {WEAPON_SOUND_* key -> soundevent name} from weapons.vdata."""
    doc = kv3_load(os.path.join(ROOT, 'scripts', 'weapons.vdata'))
    index = {}
    for block, body in doc.items():
        if not isinstance(body, dict):
            continue
        label = VDATA_LABELS.get(block)
        if not label:
            continue
        sounds = body.get('m_aShootSounds') or {}
        if not isinstance(sounds, dict):
            continue
        entry = {}
        for key, val in sounds.items():
            name = deref(val)
            if name:
                entry[key] = name
        if entry:
            index.setdefault(label, {})
            index[label].update(entry)
    return index

# ------------------------------------------------------------ 3. soundevents

SND_FILES = [
    'soundevents/game_sounds_weapons.vsndevts',
    'soundevents/game_sounds_player.vsndevts',
    'soundevents/game_sounds_footsteps.vsndevts',
    'soundevents/game_sounds_world.vsndevts',
    'soundevents/game_sounds_physics.vsndevts',
    'soundevents/game_sounds_stopsoundevents.vsndevts',
    'soundevents/game_sounds_ui.vsndevts',
    'soundevents/soundevents_from_tools.vsndevts',
]


def resolve_audio(rel):
    """'sounds/weapons/ak47/ak47_02.vsnd' -> existing file path under ROOT,
    preferring playable conversions (.wav/.mp3/.ogg) over the raw .vsnd.
    Falls back to ASSETS_SOUNDS (the shipped assets/sounds tree) when the
    export root no longer holds the file, so re-running the script never
    wipes already-shipped vsnd_files to []. Returns the relative path or
    None."""
    base = rel[:-5] if rel.endswith('.vsnd') else rel
    for ext in ('.wav', '.mp3', '.ogg', '.vsnd'):
        p = base + ext
        if os.path.isfile(os.path.join(ROOT, p)) or os.path.isfile(os.path.join(ASSETS_SOUNDS, p)):
            # Consumers fetch clips under /sounds/ — emit paths relative to
            # that root, dropping the redundant 'sounds/' VPK prefix
            # ('sounds/weapons/ak47/ak47_02.wav' -> 'weapons/ak47/ak47_02.wav').
            return p[len('sounds/'):] if p.startswith('sounds/') else p
    return None


def convert_event(name, body):
    def num(key, default=None):
        v = body.get(key, default)
        if isinstance(v, (int, float)):
            return float(v)
        return default

    tracks = {}
    files = []
    for key, val in body.items():
        m = re.match(r'vsnd_files_(track_\d+)$', key)
        if not m or not isinstance(val, list):
            continue
        resolved = []
        for v in val:
            rel = deref(v)
            if not rel:
                continue
            r = resolve_audio(rel)
            resolved.append(r)  # None = missing in export
            if r:
                files.append(r)
        tracks[m.group(1)] = resolved
    children = []
    for key, val in body.items():
        if re.match(r'soundevent_\d+$', key) and isinstance(val, list):
            for v in val:
                c = deref(v)
                if c:
                    children.append(c)
        elif re.match(r'soundevent_\d+$', key):
            c = deref(val)
            if c:
                children.append(c)

    out = {
        'type': body.get('type'),
        'vsnd_files': files,
        'tracks': tracks,
        'children': children,
        'volume': num('volume'),
        'pitch': num('pitch'),
        'position_offset': body.get('position_offset') if isinstance(body.get('position_offset'), list) else None,
        'mixgroup': body.get('mixgroup'),
    }
    vmin, vmax = num('volume_random_min'), num('volume_random_max')
    if vmin is not None or vmax is not None:
        out['volume_rand'] = [vmin if vmin is not None else 0.0,
                              vmax if vmax is not None else 0.0]
    pmin, pmax = num('pitch_random_min'), num('pitch_random_max')
    if pmin is not None or pmax is not None:
        out['pitch_rand'] = [pmin if pmin is not None else 0.0,
                             pmax if pmax is not None else 0.0]
    # include the curves whenever present (the use_* flags merely enable them)
    for flag, key in (('distance_curve', 'distance_volume_mapping_curve'),
                      ('fadetime_curve', 'fadetime_volume_mapping_curve')):
        curve = body.get(key)
        if isinstance(curve, list) and curve and isinstance(curve[0], list):
            # rows are [distance, gain, slope?, ?, ?, ?] — keep [distance, gain]
            out[flag] = [[row[0], row[1]] for row in curve if isinstance(row, list) and len(row) >= 2]
    return out

# ------------------------------------------------------------- 4b. copy missing

# Gameplay soundevents beyond the anim clips: weapon fire (via the
# weapons.vdata index), grenade throw/detonate, the C4 kit, and the
# headshot/death/damage/armor feedback set.
GAMEPLAY_SOUNDEVENTS = [
    # grenade throws / detonations (kind -> event, see demoAudio.ts)
    'HEGrenade.Throw', 'Flashbang.Throw', 'SmokeGrenade.Throw',
    'IncGrenade.Throw', 'Decoy.Throw', 'Molotov.Throw',
    'BaseGrenade.Explode', 'Flashbang.Explode', 'BaseSmokeEffect.Sound',
    'Molotov.Start', 'IncGrenade.Start',
    # C4 kit
    'c4.plant', 'c4.plantquiet', 'c4.initiate', 'c4.disarmstart',
    'c4.disarmfinish', 'c4.explode', 'c4.explode.close', 'c4.draw',
    'C4.PlantSound', 'C4.PlantSoundB', 'C4.PlantSound_10sec',
    'C4.PlantSoundB_10sec',
]
GAMEPLAY_SOUNDEVENT_RE = re.compile(
    r'^Player\.(Death|Damage|EquipArmor)'   # kill/dink/damage feedback
    r'|^(CT|T|Land)_'                        # per-surface footstep/landing kit
    r'|^Default\.WalkJump$'                  # jump takeoff
    r'|^Weapon\w*\.(Draw|Clipin|Clipout|BoltPull|BoltPull_Q|Boltback|Boltforward|AddAmmo|Slideback|Slideforward|Sliderelease)$'  # remote handling foley
    , re.I)


def gameplay_seeds(anim_events, soundevents):
    """Seed soundevent names: anim clips + weapon fire (weapons index and
    its children) + grenade/C4 kit + headshot/death/damage/armor events."""
    seeds = set()
    for model, clips in anim_events.items():
        for clip in clips.values():
            for e in clip['events']:
                seeds.add(e['soundevent'])
    # every WEAPON_SOUND_* of every weapon label (SINGLE / SPECIAL1 / …)
    for label, entry in build_weapon_index().items():
        seeds.update(entry.values())
    for name in GAMEPLAY_SOUNDEVENTS:
        if name in soundevents:
            seeds.add(name)
    for name in soundevents:
        if GAMEPLAY_SOUNDEVENT_RE.match(name):
            seeds.add(name)
    return seeds


def anim_referenced_files(anim_events, soundevents):
    """Every vsnd file referenced by gameplay soundevents (anim clips +
    weapon fire + grenade/C4 + headshot/death feedback), children expanded —
    the set the audit reports on and --copy-missing copies."""
    used = gameplay_seeds(anim_events, soundevents)
    todo = list(used)
    expanded = set(used)
    while todo:
        n = todo.pop()
        d = soundevents.get(n)
        if not d:
            continue
        for c in d.get('children', []):
            if c not in expanded:
                expanded.add(c)
                todo.append(c)
    referenced = set()
    for name in expanded:
        d = soundevents.get(name)
        if d:
            for f in d['vsnd_files']:
                if f:
                    referenced.add(f)
    return referenced


def copy_missing(soundevents):
    """Copy the audio files referenced by anim-events.json (children included)
    that are missing from assets/sounds/ from the CS2 export (preserving
    relative paths; never overwrites existing files)."""
    with open(os.path.join(OUT_DIR, 'anim-events.json')) as f:
        anim_events = json.load(f)
    referenced = anim_referenced_files(anim_events, soundevents)
    copied = skipped = failed = 0
    for f in sorted(referenced):
        rel = f[len('sounds/'):] if f.startswith('sounds/') else f
        dst = os.path.join(ASSETS_SOUNDS, rel)
        if os.path.isfile(dst):
            skipped += 1
            continue
        src = os.path.join(ROOT, f)
        if not os.path.isfile(src):
            failed += 1
            print(f'  !! not in export: {f}')
            continue
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        with open(src, 'rb') as a, open(dst, 'wb') as b:
            b.write(a.read())
        copied += 1
    print(f'copy-missing: copied {copied}, already present {skipped}, not in export {failed}')

# ------------------------------------------------------------------- 4. audit

def audit(anim_events, soundevents):
    used = gameplay_seeds(anim_events, soundevents)
    todo = list(used)
    expanded = set(used)
    while todo:
        n = todo.pop()
        d = soundevents.get(n)
        if not d:
            continue
        for c in d.get('children', []):
            if c not in expanded:
                expanded.add(c)
                todo.append(c)
    referenced = sorted(anim_referenced_files(anim_events, soundevents))
    have, missing = [], []
    for f in referenced:
        rel = f[len('sounds/'):] if f.startswith('sounds/') else f
        if os.path.isfile(os.path.join(ASSETS_SOUNDS, rel)):
            have.append(f)
        else:
            missing.append(f)
    miss_bytes = sum(os.path.getsize(os.path.join(ROOT, f)) for f in missing
                     if os.path.isfile(os.path.join(ROOT, f)))
    print('=== AUDIT ===')
    n_clips = sum(len(c) for c in anim_events.values())
    n_events = sum(len(cl['events']) for c in anim_events.values() for cl in c.values())
    print(f'anim-events.json : {len(anim_events)} models, {n_clips} clips, {n_events} events')
    print(f'soundevents.json : {len(soundevents)} soundevents total, '
          f'{len(expanded)} gameplay-referenced (anim events + weapon fire + '
          f'grenade/C4 + headshot/death feedback, incl. children)')
    print(f'audio files referenced by those events: {len(referenced)} unique')
    print(f'  already in assets/sounds : {len(have)}')
    print(f'  missing from assets/sounds: {len(missing)} '
          f'({miss_bytes / 1e6:.1f} MB in cs2_files_export/sounds)')
    if missing:
        for f in missing[:25]:
            print('    missing:', f)
        if len(missing) > 25:
            print(f'    ... and {len(missing) - 25} more')

# ------------------------------------------------------------------------ main

def main():
    copy_only = '--copy-missing' in sys.argv
    os.makedirs(OUT_DIR, exist_ok=True)
    if copy_only:
        with open(os.path.join(OUT_DIR, 'soundevents.json')) as f:
            payload = json.load(f)
        copy_missing(payload['soundevents'])
        return
    print('building anim-events.json ...')
    anim_events, stats = build_anim_events()
    print(f"  models={stats['models']} clips={stats['clips']} events={stats['events']} "
          f"unique soundevents={len(stats['soundevents'])}")
    with open(os.path.join(OUT_DIR, 'anim-events.json'), 'w') as f:
        json.dump(anim_events, f, separators=(',', ':'))

    print('building soundevents.json ...')
    events = {}
    for rel in SND_FILES:
        p = os.path.join(ROOT, rel)
        if not os.path.isfile(p):
            print(f'  !! missing {p}', file=sys.stderr)
            continue
        doc = kv3_load(p)
        for name, body in doc.items():
            if isinstance(body, dict):
                events[name] = body
    print(f'  parsed {len(events)} soundevent definitions')

    out = {}
    for name, body in events.items():
        out[name] = convert_event(name, body)

    # pull in child soundevents from ALL parsed files (incl. ui/world defs)
    todo = [c for d in out.values() for c in d['children']]
    seen = set(out)
    while todo:
        n = todo.pop()
        if n in seen:
            continue
        body = events.get(n)
        if body:
            seen.add(n)
            d = convert_event(n, body)
            out[n] = d
            todo.extend(d['children'])

    # weapons.vdata WEAPON_SOUND_* events + label index
    # (case-insensitive fallback: vdata spells Weapon_SG556.Single, the
    # soundevents file has Weapon_sg556.Single)
    events_ci = {k.lower(): v for k, v in events.items()}
    weapon_index = build_weapon_index()
    for entry in weapon_index.values():
        for name in entry.values():
            if name not in out:
                body = events.get(name) or events_ci.get(name.lower())
                if body:
                    out[name] = convert_event(name, body)
                else:
                    print(f'  !! vdata references unknown soundevent {name}', file=sys.stderr)

    payload = {'weapons': weapon_index, 'soundevents': out}
    with open(os.path.join(OUT_DIR, 'soundevents.json'), 'w') as f:
        json.dump(payload, f, separators=(',', ':'))
    print(f'  wrote {len(out)} soundevents (+{len(weapon_index)} weapon label index)')

    audit(anim_events, out)


if __name__ == '__main__':
    main()

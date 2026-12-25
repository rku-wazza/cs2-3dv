# CS2 3D Demo Viewer

A Linux desktop app for reviewing Counter-Strike 2 demos in 3D, built with Tauri, React, Three.js and a native Rust demo parser. Everything runs locally — demos are parsed on your machine and never uploaded.

**What you get:**

- **Player POV spectating** — watch the demo through any player's eyes, rendered from the demo's recorded position, pitch and yaw. Each weapon shows CS2's actual first-person model: the real arms (bare arm + fingerless glove), the gun or knife with the game's own animations — idle breathing, draw, recoil, full reload with the magazine dropping out, and the player's real inspect presses (recovered from the replicated m_bInspectPending animgraph input). All 22 knife models are in, resolved per skin from the demo's item definition indices.
- **Game-accurate 3D sound** — every sound event is scheduled at its recorded tick: gunshots (per-weapon round-robins), distant-echo crossfades, footsteps, reloads with slide/bolt foley, grenades, and the full C4 sequence with its synthesized beep schedule. Volumes, pitches and distance curves come from CS2's decompiled soundevent tables.
- **Broadcast-style match HUD** — top scoreboard, team roster cards (health bars, money, equipment), killfeed with weapon icons, radar, spectator card with the followed player's health/weapon/ammo.
- **Utility throw review** — every grenade throw listed and filterable (smoke / molotov / HE / flash / decoy), with the 3D trajectory drawn in the world and `setpos`/`setang` coordinates one click away.
- **Timeline control** — play/pause, seek, speed 0.25×–8×, round picker and stepping, freeze-time skip, follow-the-killer on death, fullscreen auto-hiding toolbars.
- **Fast replay loads** — parses are cached on disk keyed by the demo file's content hash; re-opening the same demo (even after moving the file) loads instantly.
- **Boot splash** — a small always-on-top splash appears at launch and shows the model preload/build progress; the main window only opens fully loaded. All 35 weapon models are fetched and built behind the splash (priority weapons built eagerly on 8 GB machines), so playback never hitches on a first weapon use.
- **CS2-faithful killfeed** — team-colored names (ally blue / enemy yellow, sampled from the game), weapon + modifier icons in the game's exact order.
- **Diagnostics** — the viewmodel state machine (state changes, IK grip states, ghost-guard sweeps, load failures) streams into `~/.local/state/cs2-demo-viewer/run.log`; browser harnesses (`dev/fixtures/vmcycle.html`, real `ViewmodelManager` + weapon dropdown) reproduce viewmodel timelines without the app.

## Screens

| Mode | What it shows |
| --- | --- |
| Player POV | The followed player's first-person view: weapon viewmodel, crosshair overlay reconstructed from the recorded aim direction, HUD |
| Third-Person | The followed player in the world |
| Top-Down | Tactical overhead radar view |
| Free camera | Orbit the map freely |

## Build (Linux)

**Prefer the ready-made AppImage:** every `v*` tag (or a manual run of the
"Build AppImage" action) builds and publishes it on GitHub — see
[Actions](../../actions) / [Releases](../../releases). No compiling needed.

Local build:

```bash
pnpm install
./dev/build-appimage.sh
```

First build compiles the whole Rust/Tauri stack from scratch: expect
**~15–25 min on 8 cores** (the tauri asset-compression feature and the wasm
parser build were removed — they were two ~50-minute single-threaded stalls).
Every build after that is a few minutes (warm cargo cache). The frontend is
no longer embedded into the Rust binary (that made rustc OOM on 8 GB
machines): the AppImage serves it from files under
`usr/share/cs2-demo-viewer/web/` via a `web://` protocol handler. Demo
parsing is fully native Rust in the desktop backend; the old WebAssembly
in-browser fallback was removed.

For development:

```bash
pnpm dev          # browser harness (http://127.0.0.1:5200)
pnpm desktop:dev  # desktop window with hot reload
```

## Keyboard & controls

- **Space** play/pause · **←/→** seek 5 s · **Shift+←/→** previous/next round
- **Comma/period** previous/next sampled frame · **-/=** playback speed
- **V** POV · **C** free camera · **F** fullscreen · **1–9** follow player slot · **↑/↓** cycle alive players
- Click a roster card to spectate that player; POV follows the killer when the watched player dies
- `SKIP FREEZE` jumps to the first live tick; `COPY SETPOS` / `COPY AIMPOS` give the throw's release or impact coordinates as `setpos …;setang …`

## Project layout

- `modules/app/` — React/Three.js UI, audio engine (`demoAudio.ts`), first-person viewmodels (`viewmodel.ts`, animgraph-derived state machine + hand-IK layer + ghost guard), boot splash (`splash.tsx`), run-log diagnostics (`vmLog.ts`)
- `modules/demo-parser/` — Rust parser crate (positions, weapons, kills, grenades, footsteps, bomb state; diagnostic scan binaries included)
- `src-tauri/` — desktop wrapper: native demo file picking, background parsing, the 4 GB replay cache, run-log diagnostics
- `dev/scripts/` — build tooling and the viewmodel packers (`pack-viewmodel.mjs`, `pack-all-viewmodels.mjs`) that turn CS2's exported first-person animation rigs into per-weapon GLBs
- `assets/` — map meshes, radar images, sound library (~1150 clips in CS2's own layout), HUD weapon icons, the shared arms rig and the 65 per-weapon viewmodel GLBs (all guns, all 22 knives, the grenades + C4 + decoy, and the Zeus taser)
- `dev/docs/` — project summary, the soundevents ground-truth extract (`dev/docs/cs2_soundevents_weapons_extract.json`) and the asset tool crash log (`dev/docs/exceptions.txt`)
- `dev/fixtures/` — local test fixtures and browser harnesses (`vmcycle.html`, `vmshot.html`)
- `dev/scripts/` also holds `glb-to-mesh.py`, the GLB → app map mesh converter
- `dev/build-appimage.sh` — one-command Linux AppImage build

## Notes

- Maps are rendered from decimated geometry with averaged colors — a tactical preview, not a photoreal reproduction.
- Player bodies are procedural stand-ins; character models are not extracted yet.
- Parser assets originate from an open-source CS2 demo parser project; its license/attribution ships with the redistributed parser files.
- Full project overview lives in [`dev/docs/PROJECT_SUMMARY.md`](dev/docs/PROJECT_SUMMARY.md).

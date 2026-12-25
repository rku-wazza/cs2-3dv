# CS2 3D Demo Viewer

A desktop app for reviewing Counter-Strike 2 demos in 3D, built with Tauri, React, Three.js and a native Rust demo parser, everything runs locally.

**Features:**

- **Player POV**
- **Game-accurate Sound**
- **Utility Throws**
- **Timeline Control**

## Camera Modes

| Mode | What it shows |
| --- | --- |
| Player POV | The followed player's first-person view |
| Third-Person | The followed player in the world |
| Top-Down | Tactical overhead radar view |
| Free camera | Orbit the map freely |

## Controls

- **Space** play/pause, **←/→** seek 5 s, **Shift + ←/→** previous/next round.
- **Comma/period** previous/next sampled frame, **-/=** playback speed.
- **V** POV · **C** free camera · **F** fullscreen · **1–9** change player · **↑/↓** cycle players
- Click a roster card to spectate that player.
- `SKIP FREEZE` jumps to live round; `COPY SETPOS` gives the coordinates as `setpos …;setang …`

## Build (Linux)

Local build:

```bash
pnpm install
./dev/build-appimage.sh
```

First build compiles the whole Rust/Tauri stack from scratch: expect
**~15–25 min on 8 cores**.
Every build after that is a few minutes. Demo
parsing is fully native Rust in the desktop backend.

For development:

```bash
pnpm dev          # browser harness (http://127.0.0.1:5200)
pnpm desktop:dev  # desktop window with hot reload
```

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

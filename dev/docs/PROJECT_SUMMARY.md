# CS2 Demo Viewer — Project Summary (current)

Last updated: 2026-12-12 (after removing the stale Docs summaries/checklist).

## What the project is

A Linux desktop app (Tauri v2, React, Three.js) for reviewing Counter-Strike 2 `.dem` demo files in 3D. Everything runs locally — demos are parsed on the machine, never uploaded. Target: an installable Linux AppImage (Arch/KDE Plasma 6).

## Current architecture (important — the old WASM/browser architecture is gone)

- **Parsing is fully native Rust in the Tauri backend.** There is no WebAssembly parser and no Web Worker parser anymore.
  - The parser crate lives at `modules/demo-parser/` (Rust, crate name `cs2-demo-parser-wasm` for path-compat; depends on the `source2-demo` crate, version 0.5.11, features `["cs2"]`). It exports `parse_all` / `parse_all_with` / `parse_replay_split` / `parse_demo_bin` / `scan_event_names`, plus scan binaries under `src/bin/`.
  - `src-tauri/src/main.rs` drives parsing via raw Tauri IPC: `parse_demo_path`, `parse_progress`, `parse_cancel`, `parse_wait`; the file is read into a background thread (`spawn_blocking`). Commands registered: `pick_demo_file`, `demo_cache_key`, `demo_file_info`, `parse_demo_path`, `parse_progress`, `parse_cancel`, `parse_wait`, `cache_read_summary`, `cache_read_round`, `audio_log`.
- **The frontend is no longer embedded in the Rust binary.** `tauri.conf.json` uses `frontendDist: ./web-stub` and the AppImage serves the built frontend from files under `usr/share/cs2-demo-viewer/web/` via a `web://` protocol handler. The tauri `compression` feature was dropped (it caused ~50-min cold-build stalls).
- **The frontend decodes the parse result.** The parser can emit the `Replay` either as JSON or as MessagePack (`binary = true`), and the frontend uses a small custom MessagePack decoder (`modules/app/msgpack.ts`) to build the scene faster.

## Key directories

- `modules/app/` — React/Three.js UI, state, and scene logic:
  - `App.tsx`, `main.tsx`, `devMock.ts`, `vmLog.ts` (diagnostics into `~/.local/state/cs2-demo-viewer/run.log`)
  - `loader/` — `demoLoad.ts` (file pick/drag-drop, native parse flow, cache-first), `cacheKey.ts`
  - `schema.ts` — `Replay`, `Round`, event types (`KillEvent`, `ShotEvent`, `GrenadeEvent`, `FootstepEvent`, `ReloadEvent`, etc.)
  - `scene/` — `engine.ts`, `camera.ts`, `worldObjects.ts`, `bulletHoles.ts`, `xray.ts`, `radar.ts`, `mapProps.ts`, etc.
  - `hud/` — scoreboard, roster, killfeed, mini radar, spectator card, POV crosshair reconstruction, defuse bar
  - `playback/` — step/seek/speed logic; `ui/` — timeline bar, top bar, utility panel
  - `audio/` — cues; top-level `demoAudio.ts` (sound engine), `viewmodel.ts`, `viewmodelArms.ts`, `mapCalibration.ts`, `mapChunks.ts`
- `modules/demo-parser/` — the Rust parser crate (above).
- `src-tauri/` — Tauri backend: native file picking (rfd), parse job registry with progress/cancel/wait, 4 GB replay cache (`cache_read_summary`, `cache_read_round`), run-log streaming, main window/splash setup.
- `dev/scripts/` — build tooling: `pack-viewmodel.mjs`, `pack-all-viewmodels.mjs`, map/prop/lightmap/effects extraction, `finalize-appimage.py`, `_sky.py`, etc.
- `assets/` — map meshes, radar images, sound library (~1150 clips in CS2 layout), HUD weapon icons, shared arms rig, 65 per-weapon viewmodel GLBs (all guns, all 22 knives, grenades + C4 + decoy, Zeus taser).
- `dev/build-appimage.sh` — one-command Linux AppImage build (dependency install, compile frontend + Rust, bundling, audio plugin staging, finalization).
- `.github/workflows/build-appimage.yml` — builds on `v*` tags (attaches AppImage to a GitHub Release) and on manual dispatch (uploads as artifact).
- `dev/docs/` — currently contains only `cs2_soundevents_weapons_extract.json` (ground-truth volume/pitch/curve/files tables for weapon shot sounds; consumed by `modules/app/demoAudio.ts`).

## Key facts

- Parse pipeline: pick file (or drag&drop) → `demo_cache_key` (content hash) → check cache → `parse_demo_path` (background job) → progress polling → `parse_wait` returns the summary (MessagePack) → frontend decodes and builds the scene. Re-opening the same demo loads from cache.
- Tauri dev command runs the Vite dev server; `pnpm dev` is the browser harness, `pnpm desktop:dev` is the desktop window.
- Build notes: first build ~15–25 min on 8 cores; subsequent builds a few minutes with warm cargo cache. The AppImage is placed in the repo folder as `CS2-Demo-Viewer-x86_64.AppImage`.
- Known remaining gaps (per README): footstep clips are bundled but not yet played (parser doesn't capture footstep events); no in-app mixer/master volume (each clip has its own gain node); player character models are procedural stand-ins (no extracted character models).
- The parser crate is also usable natively (the `--no-default-features` native iteration build) via the `src/bin/*` scan binaries; the wasm-bindgen deps are optional and the crate is currently wired into the Tauri backend only.

## Docs policy

The previous Docs files (CHECKLIST.txt, CS2_Demo_Viewer_Project_Summary.txt, CS2_Demo_Viewer_Project_Summary_Condensed.txt, PROJECT_FILE_GUIDE.txt) described the old WASM-in-browser architecture and were removed as stale. If you need per-file documentation, regenerate it from the current code rather than restoring them.

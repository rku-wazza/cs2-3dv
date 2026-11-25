# CS2 3D Demo Viewer

A desktop CS2 demo review app with an optional browser development mode. Demo parsing runs in a Web Worker with the CS2-compatible WebAssembly parser; the demo is not uploaded. The React/Three.js app loads one map mesh on demand and supports player POV from recorded pitch and yaw, an in-world aim point, a broadcast-style match HUD, utility filters, grenade paths, and copyable throw coordinates.

## Run locally

```powershell
pnpm install
pnpm dev
```

Open the local URL printed by Vite (currently `http://127.0.0.1:5173`). Select or drag a raw CS2 `.dem` file onto the app, then choose a utility row to jump to its throw POV.

## Desktop app

The Tauri desktop build packages the production frontend and map assets inside an installable app. Once installed, it opens directly as a desktop window and does not start the local Vite server.

```bash
pnpm install
pnpm desktop:dev    # development window; runs Vite for hot reload
pnpm desktop:build --bundles appimage  # Linux AppImage
```

The Linux AppImage is copied to the project root as `CS2-Demo-Viewer-x86_64.AppImage`; launch it directly. This x86_64 build was made on Arch Linux and requires a modern Linux system with glibc 2.34 or newer; AppImage does not guarantee compatibility with every distribution or very old releases. The packaged app starts a demo in first-person view of the first living player.

## Project folders

- `assets/maps/`: map meshes and radar images
- `modules/app/`: React/Three.js interface and WebAssembly parser bindings
- `modules/demo-parser/`: Rust parser source
- `src-tauri/`: desktop wrapper and Linux packaging configuration
- `build/`: generated frontend and compiler output
- `CS2-Demo-Viewer-x86_64.AppImage`: ready-to-launch Linux app

`COPY SETPOS` copies the throw release coordinates and recorded angles as `setpos …;setang …`. `COPY AIMPOS` copies the first point hit on the loaded map mesh by the recorded aim ray; if it misses, it copies a point 4096 units down the ray. The demo records view angles, but not a player's custom crosshair appearance or color, so the viewer reconstructs the aim direction and center reticle.

## Replay controls

- Space: play / pause
- Left / right: seek 5 seconds; Shift + left / right: previous / next round
- Comma / period: previous / next sampled frame
- `-` / `=`: decrease / increase playback speed
- F: toggle fullscreen; V: POV; C: free camera
- Up / down arrows: spectate the next / previous (alive) player, wrapping around; with nobody followed, up picks the first
- 1–9: follow the matching player slot
- Click a player in the left or right roster to switch POV. During playback, POV follows the killer when the watched player dies.
- `SKIP FREEZE` jumps to the first live-play tick. Arrow controls step sampled frames; play/pause use icon buttons.
- The selected player's bottom-center card shows name, health, active weapon and loaded clip ammo when the demo provides it.
- The toolbar also has a fullscreen button, round buttons, camera/player selectors and speed menu.
- The toolbar's FPS menu can measure live and average rendered FPS and copy a diagnostic log with separate playing/paused averages, frame counts, min/max FPS, viewport size, WebGL renderer, draw calls and triangle count. Rendering stays continuous while the monitor is enabled so it can measure paused playback.
- The 3D map loader filters green-dominant triangles from a mixed translucent terrain group, removes exact duplicate faces, and simplifies the tactical map mesh by about 12% to reduce small decorative geometry. The source export does not identify individual props, so this can remove some green map details or soften structural corners; inspect lineup-critical cover after map updates.
- Fullscreen contains the viewer, playback bar and Throw Position panel; Action jump controls have been removed.
- The top-center HUD shows the round clock and phase (`FREEZETIME`, `LIVE`, `BOMB`, or `ROUND END`); the bottom counter shows elapsed round time and round duration.

## Current build notes

- 3D maps use decimated geometry with averaged material colors. This is a useful tactical shape preview, not a photoreal reproduction of the game.
- Player bodies are procedural stand-ins; map textures, CS2 character/weapon models, full-round camera navigation, and 6 GB peak-memory profiling remain to be implemented.
- Each map asset is about 1–2 MB compressed and loaded only for the open replay. The 3D canvas caps device pixel ratio at 1.5 and requests the low-power WebGL profile.
- `modules/demo-parser` contains the parser crate used to build `modules/app/parser/demo_parser_bg.wasm`. The Linux frontend/AppImage build regenerates this WASM automatically through `pnpm build:parser`; it requires Rust with the `wasm32-unknown-unknown` target and `wasm-bindgen-cli` 0.2.125. On Windows, use `./modules/demo-parser/build.ps1` with the Rust target and matching CLI installed.
- The parser assets originate from the earlier open-source parser project; keep its license/attribution with redistributed parser files.

To build and finalize a Gear Lever-recognized Type 2 AppImage on Linux, run:

```bash
pnpm desktop:appimage
```

The finalization script sets the Type 2 marker, verifies the AppImage runtime, and copies the package to the project root.

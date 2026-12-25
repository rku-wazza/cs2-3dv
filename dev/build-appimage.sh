#!/usr/bin/env bash
# Build the CS2 Demo Viewer AppImage.
# Run it from the project root:  ./dev/build-appimage.sh
# The finished AppImage is placed in this folder as: CS2-Demo-Viewer-x86_64.AppImage
set -euo pipefail
cd "$(dirname "$0")/../.."

echo "==> [1/4] Checking dependencies"
pnpm install

echo "==> [2/4] Compiling the app (frontend + Rust)"
# mold (the fast linker, if present in ~/.local/opt) — run the whole compile
# through `mold -run`, which transparently redirects every `ld` invocation to
# mold. The default GNU ld can take minutes on this app's link; mold seconds.
MOLD_BIN="$HOME/.local/opt/mold/bin/mold"
if [ -x "$MOLD_BIN" ]; then
    CARGO_RUN=("$MOLD_BIN" -run)
else
    CARGO_RUN=()
fi
pnpm build  # tsc + vite: produces build/web, copied into the AppDir below
# Tauri's own bundling step fails on this machine, so we tolerate its failure:
# it still compiles everything and prepares the AppDir that we bundle ourselves.
"${CARGO_RUN[@]}" pnpm exec tauri build --bundles appimage || true

BUNDLE_DIR="src-tauri/target/release/bundle/appimage"
APPDIR="$PWD/$BUNDLE_DIR/CS2 Demo Viewer.AppDir"
BINARY="$APPDIR/usr/bin/cs2_demo_viewer"
RELEASE_BIN="$PWD/src-tauri/target/release/cs2_demo_viewer"
LINUXDEPLOY=$(ls "$HOME"/.cache/tauri/linuxdeploy-*-x86_64.AppImage 2>/dev/null | head -n 1 || true)

if [ ! -x "$RELEASE_BIN" ]; then
    echo "ERROR: the app binary was not built. Look for compiler errors above." >&2
    exit 1
fi
# Deploy the FRESH binary into the AppDir ourselves — never trust that the
# tolerated tauri-bundle failure left the AppDir current.
mkdir -p "$APPDIR/usr/bin"
cp -f "$RELEASE_BIN" "$BINARY"
# The frontend is NO LONGER embedded in the binary (that made rustc hold
# 767 MB in RAM and OOM on this 8 GB machine). It ships as files next to the
# executable; linuxdeploy packs the whole AppDir into the squashfs, so placing
# the fresh build/web here IS the freshness gate.
FRONTEND="$PWD/build/web"
if [ ! -f "$FRONTEND/index.html" ]; then
    echo "ERROR: build/web/index.html missing — frontend build failed." >&2
    exit 1
fi
rm -rf "$APPDIR/usr/share/cs2-demo-viewer/web"
mkdir -p "$APPDIR/usr/share/cs2-demo-viewer/web"
cp -a "$FRONTEND/." "$APPDIR/usr/share/cs2-demo-viewer/web/"
# Also drop a copy next to the raw binary so it can run un-bundled.
rm -rf "$PWD/src-tauri/target/release/web"
cp -a "$FRONTEND" "$PWD/src-tauri/target/release/web"
if [ -z "$LINUXDEPLOY" ]; then
    echo "ERROR: linuxdeploy not found in ~/.cache/tauri. Run 'pnpm exec tauri build --bundles appimage' once so Tauri downloads it." >&2
    exit 1
fi

echo "==> [3/4] Bundling the AppImage with linuxdeploy"
# Stage GStreamer audio plugins into the AppDir so WebKitGTK's Web Audio
# can reach the system PipeWire/PulseAudio/ALSA sound server. Without these,
# the app never appears as an audio stream in KDE's volume control.
GST_STAGE="$HOME/.cache/codex-build-tools/patchelf/gstreamer-plugins"
GST_GOOD="$HOME/.cache/codex-build-tools/patchelf/gst-plugins-good-unpacked/usr/lib/gstreamer-1.0"
if [ -d "$GST_STAGE" ]; then
    mkdir -p "$APPDIR/usr/lib/gstreamer-1.0"
    cp -aL "$GST_STAGE"/. "$APPDIR/usr/lib/gstreamer-1.0/"
    # gst-plugins-good extras that the system does not have installed.
    # - libgstautodetect.so provides autoaudiosink (WebKitGTK web audio output)
    # - libgstinterleave.so provides deinterleave (WebKitGTK's decodeAudioData
    #   pipeline links wavparse -> deinterleave; without it every clip fails
    #   to decode and the app is silent)
    # - libgstmpg123.so provides MP3 decode for the exported handling clips
    #   (many reload/draw clips are .mp3 in the CS2 asset export)
    # - libgstaudioparsers.so provides mpegaudioparse, which decodebin needs
    #   in front of the MP3 decoder
    # Copy only the minimal set; copying the whole package pulls exotic sinks
    # whose system libraries do not exist here and would break linuxdeploy's
    # dependency deployment.
    if [ -d "$GST_GOOD" ]; then
        for plugin in libgstautodetect.so libgstinterleave.so libgstmpg123.so libgstaudioparsers.so; do
            [ -f "$GST_GOOD/$plugin" ] && cp -n "$GST_GOOD/$plugin" "$APPDIR/usr/lib/gstreamer-1.0/"
        done
    fi
    cat > "$APPDIR/apprun-hooks/10-audio-plugins.sh" << 'HOOK'
#!/bin/sh
export GST_PLUGIN_PATH_1_0="${APPDIR}/usr/lib/gstreamer-1.0${GST_PLUGIN_PATH_1_0:+:$GST_PLUGIN_PATH_1_0}"
# Launch diagnostics: append what the audio stack has available to the run
# log so sound failures can be diagnosed afterwards.
LOGDIR="${XDG_STATE_HOME:-$HOME/.local/state}/cs2-demo-viewer"
LOGF="$LOGDIR/run.log"
mkdir -p "$LOGDIR" 2>/dev/null
{
    echo "$(date -u '+%Y-%m-%d %H:%M:%S UTC') | --- LAUNCH (AppRun hook) ---"
    echo "APPDIR=$APPDIR"
    echo "GST_PLUGIN_PATH_1_0=$GST_PLUGIN_PATH_1_0"
    if [ -d "$APPDIR/usr/lib/gstreamer-1.0" ]; then
        echo "bundled GStreamer plugin files: $(find "$APPDIR/usr/lib/gstreamer-1.0" -maxdepth 1 -name 'libgst*.so' -type f | wc -l)"
    else
        echo "ERROR: bundled GStreamer plugin directory is MISSING"
    fi
    if command -v gst-inspect-1.0 >/dev/null 2>&1; then
        GST_PLUGIN_PATH="$APPDIR/usr/lib/gstreamer-1.0" \
        GST_PLUGIN_PATH_1_0="$APPDIR/usr/lib/gstreamer-1.0" \
        GST_PLUGIN_SYSTEM_PATH= GST_PLUGIN_SYSTEM_PATH_1_0= \
        gst-inspect-1.0 -b 2>&1 | grep -E "^" | head -30 | sed 's/^/blacklisted: /'
        for element in autoaudiosink pulsesink pipewiresink alsasink wavparse; do
            if GST_PLUGIN_PATH="$APPDIR/usr/lib/gstreamer-1.0" \
               GST_PLUGIN_PATH_1_0="$APPDIR/usr/lib/gstreamer-1.0" \
               GST_PLUGIN_SYSTEM_PATH= GST_PLUGIN_SYSTEM_PATH_1_0= \
               gst-inspect-1.0 "$element" >/dev/null 2>&1; then
                echo "sink/element AVAILABLE: $element"
            else
                echo "sink/element MISSING: $element"
            fi
        done
    else
        echo "gst-inspect-1.0 not installed on host; skipped element probes"
    fi
} >> "$LOGF" 2>&1
HOOK
    chmod +x "$APPDIR/apprun-hooks/10-audio-plugins.sh"
else
    echo "WARNING: $GST_STAGE not found; the build will have NO bundled audio plugins." >&2
fi
rm -f "$BUNDLE_DIR/CS2-Demo-Viewer-x86_64.AppImage"
# LDAI_OUTPUT is the current linuxdeploy output variable ($OUTPUT is
# deprecated; newer builds ignore it and drop a derived-name file in the CWD,
# which is where duplicate AppImages came from). Exported, not prefixed to
# the command: the earlier prefixed form broke when the ARCH comment was
# inserted between the continuation lines.
export LDAI_OUTPUT="$PWD/$BUNDLE_DIR/CS2-Demo-Viewer-x86_64.AppImage"
# ARCH must be pinned: the AppDir contains both usr/lib and usr/lib64 (the
# lib64 one is WebKit's helper processes and is required at runtime), and
# appimagetool refuses to guess between them.
ARCH=x86_64 "$LINUXDEPLOY" --appimage-extract-and-run \
    --appdir="$APPDIR" \
    -e "$BINARY" \
    -d "$APPDIR/usr/share/applications/CS2 Demo Viewer.desktop" \
    -i "$APPDIR/CS2 Demo Viewer.png" \
    --plugin gtk \
    --output appimage

echo "==> [4/4] Finalizing (Type 2 marker + copy to project root)"
python3 dev/scripts/finalize-appimage.py

echo
echo "Done! Your app is here: $(pwd)/CS2-Demo-Viewer-x86_64.AppImage"

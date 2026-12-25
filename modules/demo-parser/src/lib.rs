//! CS2 demo parser in WebAssembly.
//!
//! Reads the bytes of a `.dem` (CS2 / Source 2) and emits the `Replay` JSON in
//! the `replay-schema 2D` format, the same contract the 2D viewer consumes. Runs
//! in the browser inside a Web Worker; no data leaves the machine.
//!
//! Uses `source2-demo` (a streaming, event-driven parser), so memory usage stays
//! well below the wasm32 4 GB ceiling, even on long demos.

use source2_demo::prelude::*;
use std::cell::RefCell;
use std::rc::Rc;

mod aim;
mod assemble;
mod collector;
mod events;
mod motion;
mod props;
mod schema;
mod voice;
mod weapons;

use assemble::{build_replay, build_summary, build_voice_blob};
use collector::Collector;

const DEMO_TICK_RATE: f64 = 64.0;
const GENERATED_BY: &str = "cs2-demo-parser-wasm@0.0.0";

/// Parses the bytes of a `.dem` in a single pass and returns `(Replay JSON, voice
/// blob)`. The `Replay` matches `replay-schema 2D`; the blob follows the `CLV2`
/// layout (see `assemble::build_voice_blob`), empty when the demo has no voice.
/// `frame_rate` is the number of gameplay samples per second (downsample); 8 is a
/// good default. Voice is not affected by the downsample (all packets are kept).
pub fn parse_all<F: FnMut(u32, u32, u32) + 'static>(
    bytes: &[u8],
    frame_rate: u32,
    on_progress: F,
) -> Result<(String, Vec<u8>), String> {
    let (bin, voice) = parse_all_with(bytes, frame_rate, on_progress, false)?;
    let json = String::from_utf8(bin).map_err(|e| format!("{e}"))?;
    Ok((json, voice))
}

/// Core parse pipeline shared by the JSON (native/debug) and MessagePack (app)
/// serializers. With `binary` the `Replay` is returned as MessagePack bytes
/// (named-field maps), which the app decodes far faster than JSON.
pub fn parse_all_with<F: FnMut(u32, u32, u32) + 'static>(
    bytes: &[u8],
    frame_rate: u32,
    on_progress: F,
    binary: bool,
) -> Result<(Vec<u8>, Vec<u8>), String> {
    let frame_rate = frame_rate.max(1);
    let tick_step = ((DEMO_TICK_RATE / frame_rate as f64).round() as u32).max(1);

    let mut parser = Parser::from_slice(bytes).map_err(|e| format!("{e}"))?;
    // Total ticks come from the file header (read up front), the progress denominator.
    let total_ticks = parser.replay_info().playback_ticks() as u32;
    let collector: Rc<RefCell<Collector>> = parser.register_observer::<Collector>();
    {
        let mut c = collector.borrow_mut();
        c.tick_step = tick_step;
        c.total_ticks = total_ticks;
        c.progress = Some(Box::new(on_progress));
    }
    parser.run_to_end().map_err(|e| format!("{e}"))?;

    // Pull the progress sink back out to report the post-loop stages directly.
    let mut progress = collector.borrow_mut().progress.take();
    let mut report = |stage: u32| {
        if let Some(cb) = progress.as_mut() {
            cb(stage, 0, 0);
        }
    };

    let c = collector.borrow();
    #[cfg(not(feature = "wasm"))]
    eprintln!(
        "[debug] frames={} freeze_ends={} official_ends={} events={} map='{}' voice_pkts={} voice_codec='{}' voice_non_opus={} defuse_begins={} defuse_ends={}",
        c.frames.len(),
        c.freeze_ends.len(),
        c.official_ends.len(),
        c.events.len(),
        c.map_name,
        c.voice.len(),
        c.voice_codec,
        c.voice_non_opus,
        c.defuse_begins.len(),
        c.defuse_ends.len(),
    );
    report(1); // building the replay
    let replay = build_replay(&c);
    report(2); // serializing
    let bin = if binary {
        rmp_serde::to_vec_named(&replay).map_err(|e| format!("{e}"))?
    } else {
        serde_json::to_string(&replay).map_err(|e| format!("{e}"))?.into_bytes()
    };
    let voice = build_voice_blob(&c);
    Ok((bin, voice))
}

pub struct SplitReplayBytes {
    pub summary: Vec<u8>,
    pub rounds: Vec<Vec<u8>>, // one rmp_serde::to_vec_named(&round) per Round
    pub voice: Vec<u8>,
}

pub fn parse_replay_split<F: FnMut(u32, u32, u32) + 'static>(
    bytes: &[u8],
    frame_rate: u32,
    on_progress: F,
) -> Result<SplitReplayBytes, String> {
    let frame_rate = frame_rate.max(1);
    let tick_step = ((DEMO_TICK_RATE as f32) / (frame_rate as f32)).round().max(1.0) as u32;
    let mut parser = Parser::from_slice(bytes).map_err(|e| format!("{e}"))?;
    let total_ticks = parser.replay_info().playback_ticks() as u32;
    let collector: Rc<RefCell<Collector>> = parser.register_observer::<Collector>();
    {
        let mut c = collector.borrow_mut();
        c.tick_step = tick_step;
        c.total_ticks = total_ticks;
        c.progress = Some(Box::new(on_progress));
    }
    parser.run_to_end().map_err(|e| format!("{e}"))?;

    let mut progress = collector.borrow_mut().progress.take();
    let mut report = |stage: u32| {
        if let Some(cb) = progress.as_mut() {
            cb(stage, 0, 0);
        }
    };
    report(1); // building the replay
    let c = collector.borrow();
    let replay = build_replay(&c);
    let voice = build_voice_blob(&c);
    drop(c);
    drop(collector);

    report(2); // splitting into summary + rounds
    let summary_replay = build_summary(&replay);
    let summary = rmp_serde::to_vec_named(&summary_replay).map_err(|e| format!("{e}"))?;
    let mut rounds = Vec::with_capacity(replay.rounds.len());
    for round in &replay.rounds {
        rounds.push(rmp_serde::to_vec_named(round).map_err(|e| format!("{e}"))?);
    }
    Ok(SplitReplayBytes { summary, rounds, voice })
}

// --------------------------------------------------------------- wasm api ----

#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

/// Initializes readable panic hooks in the browser console. Idempotent.
#[cfg(feature = "wasm")]
#[wasm_bindgen(start)]
pub fn init() {
    console_error_panic_hook::set_once();
}

/// Binary parser output for the worker: the `Replay` as MessagePack bytes and
/// the voice blob (`CLV2` layout). Getters clone because `Vec<u8>` becomes a
/// copied `Uint8Array` in JS.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub struct ParseOutputBin {
    replay: Vec<u8>,
    voice: Vec<u8>,
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
impl ParseOutputBin {
    /// `Replay` serialized as MessagePack (named maps), consumed by
    /// `decodeMsgpack` in the app.
    #[wasm_bindgen(getter)]
    pub fn replay(&self) -> Vec<u8> {
        self.replay.clone()
    }
    /// Voice blob in the `CLV2` layout. Empty when the demo has no voice.
    #[wasm_bindgen(getter)]
    pub fn voice(&self) -> Vec<u8> {
        self.voice.clone()
    }
}

/// Worker entry point: parses the `.dem` bytes and returns the MessagePack
/// `Replay` plus the voice blob. Throws an error string on failure.
#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn parse_demo_bin(
    bytes: &[u8],
    frame_rate: u32,
    on_progress: Option<js_sys::Function>,
) -> Result<ParseOutputBin, JsValue> {
    let cb = move |stage: u32, cur: u32, total: u32| {
        if let Some(f) = &on_progress {
            let _ = f.call3(
                &JsValue::NULL,
                &JsValue::from_f64(stage as f64),
                &JsValue::from_f64(cur as f64),
                &JsValue::from_f64(total as f64),
            );
        }
    };
    let (replay, voice) = parse_all_with(bytes, frame_rate, cb, true).map_err(|e| JsValue::from_str(&e))?;
    Ok(ParseOutputBin { replay, voice })
}

/// Diagnostic pass: streams the demo and counts every game-event name without
/// building a replay. Used by the `event-scan` binary to answer what the demo
/// can tell the viewer (footsteps, pickups, equips, drops, ...).
pub fn scan_event_names<F, G>(bytes: &[u8], on_progress: F, on_event: G) -> Result<(), String>
where
    F: FnMut(u32, u32, u32) + 'static,
    G: FnMut(&str) + 'static,
{
    #[derive(Default)]
    struct EventScanner {
        progress: Option<Box<dyn FnMut(u32, u32, u32)>>,
        on_event: Option<Box<dyn FnMut(&str)>>,
    }

    impl Observer for EventScanner {
        fn interests(&self) -> Interests {
            Interests::BASE_GAME_EVENT
        }

        #[on_tick_end]
        fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
            if let Some(cb) = self.progress.as_mut() {
                cb(0, ctx.tick(), 1);
            }
            Ok(())
        }

        #[on_game_event]
        fn on_game_event(&mut self, _ctx: &Context, ge: &GameEvent) -> ObserverResult {
            if let Some(cb) = self.on_event.as_mut() {
                cb(ge.name());
            }
            Ok(())
        }
    }

    let mut parser = Parser::from_slice(bytes).map_err(|e| format!("{e}"))?;
    let scanner: Rc<RefCell<EventScanner>> = parser.register_observer::<EventScanner>();
    {
        let mut s = scanner.borrow_mut();
        s.progress = Some(Box::new(on_progress));
        s.on_event = Some(Box::new(on_event));
    }
    parser.run_to_end().map_err(|e| format!("{e}"))?;
    Ok(())
}

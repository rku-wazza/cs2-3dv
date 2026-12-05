// Diagnostic: produce the exact cache payload the app would write for a demo
// (v3 path): summary.msgpack + round-N.msgpack + voice.bin in a directory.
// Usage: dump-cache <demo> <out-dir> [frameRate=64]
use cs2_demo_parser_wasm::parse_replay_split;
use std::fs;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 3 {
        eprintln!("usage: dump-cache <demo> <out-dir> [frameRate]");
        std::process::exit(1);
    }
    let demo = &args[1];
    let out = &args[2];
    let frame_rate: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(64);
    let bytes = fs::read(demo).expect("read demo");
    eprintln!("[dump-cache] parsing {} ({} bytes) @{}fps ...", demo, bytes.len(), frame_rate);
    let split = parse_replay_split(&bytes, frame_rate, |s, c, t| {
        if t > 0 { eprintln!("[dump-cache] stage {} {}/{}", s, c, t); }
    }).expect("parse");
    let _ = fs::remove_dir_all(out);
    fs::create_dir_all(out).unwrap();
    fs::write(format!("{out}/summary.msgpack"), &split.summary).unwrap();
    for (i, r) in split.rounds.iter().enumerate() {
        fs::write(format!("{out}/round-{}.msgpack", i), r).unwrap();
    }
    if !split.voice.is_empty() {
        fs::write(format!("{out}/voice.bin"), &split.voice).unwrap();
    }
    eprintln!("[dump-cache] wrote {} rounds -> {}", split.rounds.len(), out);
}

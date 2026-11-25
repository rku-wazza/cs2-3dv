// Diagnostic binary: counts every game-event name in a demo, to answer what
// the demo can tell the viewer (footsteps, pickups, equips, drops, ...).
// Usage: event-scan <input.dem>
use std::collections::BTreeMap;
use std::fs;

fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.len() < 2 {
        eprintln!("usage: event-scan <input.dem>");
        std::process::exit(1);
    }
    let bytes = fs::read(&args[1]).expect("read demo");
    let on_progress = |stage: u32, cur: u32, total: u32| {
        if stage == 0 && total > 0 && cur % 5000 == 0 {
            eprintln!("[event-scan] tick {:.0}%", cur as f32 / total as f32 * 100.0);
        }
    };
    // Diagnostic pass: the crate streams every game event to the callback.
    let result = {
        let counts = std::sync::Arc::new(std::sync::Mutex::new(BTreeMap::new()));
        let sink = counts.clone();
        let out = cs2_demo_parser_wasm::scan_event_names(&bytes, on_progress, move |name: &str| {
            *sink.lock().unwrap().entry(name.to_string()).or_insert(0) += 1;
        });
        (out, counts)
    };
    match result.0 {
        Ok(_) => {
            let counts = std::sync::Arc::try_unwrap(result.1)
                .ok()
                .map(|m| m.into_inner().unwrap())
                .unwrap_or_default();
            println!("event_name,count");
            for (name, count) in counts {
                println!("{},{}", name, count);
            }
        }
        Err(e) => {
            eprintln!("[event-scan] error: {}", e);
            std::process::exit(1);
        }
    }
}

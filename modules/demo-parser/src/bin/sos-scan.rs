// Diagnostic: collect the server's SOS sound-event stream and correlate each
// soundevent hash with the game events firing at the same tick, to build the
// hash -> sound-name mapping for future game-accurate audio.
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use std::collections::BTreeMap;

#[derive(Default)]
struct Scan {
    sos: Vec<(u32, u32)>,                     // (tick, hash)
    events: Vec<(u32, String)>,               // (tick, event name)
}
#[observer]
#[uses_all]
impl Scan {
    #[on_message]
    fn on_sos(&mut self, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
        self.sos.push((ctx.tick(), msg.soundevent_hash.unwrap_or(0)));
        Ok(())
    }
    #[on_game_event]
    fn on_ge(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        self.events.push((ctx.tick(), ge.name().to_string()));
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: sos-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();
    // hash -> total count, and hash -> (event name -> co-occurrence at same tick)
    let mut counts: BTreeMap<u32, u64> = BTreeMap::new();
    let mut co: BTreeMap<u32, BTreeMap<String, u64>> = BTreeMap::new();
    // index game events by tick for O(1) co-occurrence lookup
    let mut by_tick: BTreeMap<u32, Vec<&str>> = BTreeMap::new();
    for (tick, name) in &obs.events {
        by_tick.entry(*tick).or_default().push(name.as_str());
    }
    for (tick, hash) in &obs.sos {
        *counts.entry(*hash).or_insert(0) += 1;
        if let Some(names) = by_tick.get(tick) {
            for n in names {
                *co.entry(*hash).or_default().entry((*n).to_string()).or_insert(0) += 1;
            }
        }
    }
    println!("hash,count,best_matching_events (same-tick co-occurrence)");
    for (hash, count) in &counts {
        let matches = co.get(hash);
        let summary = match matches {
            Some(m) => {
                let mut v: Vec<(&String, &u64)> = m.iter().collect();
                v.sort_by_key(|(_, c)| std::cmp::Reverse(**c));
                v.iter().take(3)
                    .map(|(n, c)| format!("{}={}", n, c))
                    .collect::<Vec<_>>()
                    .join(" ")
            }
            None => "-".to_string(),
        };
        println!("{},{},{}", hash, count, summary);
    }
}

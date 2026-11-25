// Diagnostic: SOS hash -> sound mapping via SOURCE ENTITY matching.
// SOS events carry source_entity_index (the entity that played the sound);
// game events carry userid_pawn (the acting pawn). Matching (entity, ±8
// ticks) gives precise hash -> weapon / hash -> event mappings.
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use std::collections::{BTreeMap, HashMap};

#[derive(Default)]
struct Scan {
    sos: Vec<(u32, u32, i32)>,           // (tick, hash, entity index)
    fires: Vec<(u32, i32, String)>,      // (tick, pawn entity index, raw item)
    steps: Vec<(u32, i32)>,              // (tick, pawn entity index)
}
#[observer]
#[uses_all]
impl Scan {
    #[on_message]
    fn on_sos(&mut self, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
        self.sos.push((ctx.tick(), msg.soundevent_hash.unwrap_or(0), msg.source_entity_index.unwrap_or(-1)));
        Ok(())
    }
    #[on_game_event]
    fn on_ge(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let tick = ctx.tick();
        let name = ge.name().to_string();
        let pawn = |ge: &GameEvent, key: &str| -> Option<i32> {
            ge.get_value(key).ok().and_then(|v| v.try_into().ok())
                .and_then(|h: i32| ctx.entities().get_by_handle(h as u32 as usize).ok())
                .map(|p| p.index() as i32)
        };
        match name.as_str() {
            "weapon_fire" => {
                let raw = ge.get_value("weapon").ok().and_then(|v| v.try_into().ok()).unwrap_or_default();
                if let Some(p) = pawn(ge, "userid_pawn") { self.fires.push((tick, p, raw)); }
            }
            "player_footstep" => {
                if let Some(p) = pawn(ge, "userid_pawn") { self.steps.push((tick, p)); }
            }
            _ => {}
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: sos-map <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();

    // SOS events bucketed by entity index for windowed lookup.
    let mut sos_by_entity: HashMap<i32, Vec<(u32, u32)>> = HashMap::new();
    for (tick, hash, entity) in &obs.sos {
        if *entity >= 0 { sos_by_entity.entry(*entity).or_default().push((*tick, *hash)); }
    }
    let window: u32 = 2;

    // For each weapon_fire: find same-entity SOS hashes in the window.
    let mut wep_votes: BTreeMap<u32, BTreeMap<String, u64>> = BTreeMap::new();
    for (tick, pawn, raw) in &obs.fires {
        if let Some(list) = sos_by_entity.get(pawn) {
            for (st, sh) in list {
                if st.abs_diff(*tick) <= window {
                    *wep_votes.entry(*sh).or_default().entry(raw.clone()).or_insert(0) += 1;
                }
            }
        }
    }
    let mut step_votes: BTreeMap<u32, u64> = BTreeMap::new();
    for (tick, pawn) in &obs.steps {
        if let Some(list) = sos_by_entity.get(pawn) {
            for (st, sh) in list {
                if st.abs_diff(*tick) <= window { *step_votes.entry(*sh).or_insert(0) += 1; }
            }
        }
    }
    println!("== weapon_fire mapping (hash -> weapon, purity):");
    for (hash, m) in &wep_votes {
        let total: u64 = m.values().sum();
        let mut v: Vec<(&String, &u64)> = m.iter().collect();
        v.sort_by_key(|(_, c)| std::cmp::Reverse(**c));
        let (w, c) = v[0];
        println!("hash={} fire_votes={} best={} purity={:.0}%", hash, total, w, *c as f64 * 100.0 / total as f64);
    }
    println!("== player_footstep mapping:");
    let total_steps: u64 = step_votes.values().sum();
    for (hash, c) in &step_votes {
        println!("hash={} step_votes={} share={:.0}%", hash, c, *c as f64 * 100.0 / total_steps.max(1) as f64);
    }
}

// Diagnostic: timeline of m_bInspectPending on weapon entities.
use source2_demo::prelude::*;

fn prop_bool(e: &Entity, name: &str) -> bool {
    matches!(e.get_property(name), Ok(FieldValue::Boolean(true)))
}
fn prop_i32(e: &Entity, name: &str) -> i32 {
    match e.get_property(name) {
        Ok(FieldValue::Signed32(v)) => *v,
        Ok(FieldValue::Unsigned32(v)) => *v as i32,
        _ => 0,
    }
}

#[derive(Default)]
struct Scan {
    pending: std::collections::HashMap<u32, bool>,
    events: Vec<(u32, i32, bool)>, // tick, entity index, should_loop
}
#[observer]
#[uses_all]
impl Scan {
    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        let mut seen = std::collections::HashSet::new();
        for e in ctx.entities().iter() {
            let cn = e.class().name().to_string();
            if !cn.starts_with("CWeapon") && !cn.contains("AK47") && !cn.contains("Knife")
                && !cn.contains("C4") && !cn.contains("Flashbang") && !cn.contains("HEGrenade")
                && !cn.contains("Incendiary") && !cn.contains("Smoke") { continue }
            let Ok(p) = e.get_property("m_bInspectPending") else { continue };
            let FieldValue::Boolean(v) = p else { continue };
            seen.insert(e.index());
            let prev = self.pending.insert(e.index(), *v);
            if *v && prev != Some(true) {
                let weapon_idx = prop_i32(e, "m_hOwnerEntity");
                self.events.push((ctx.tick(), e.index() as i32, prop_bool(e, "m_bInspectShouldLoop")));
                let _ = weapon_idx;
            }
        }
        for k in self.pending.keys().copied().collect::<Vec<_>>() {
            if !seen.contains(&k) { self.pending.remove(&k); }
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: btnscan <demo.dem>");
    let bytes = std::fs::read(&path).expect("read");
    let mut parser = Parser::from_slice(&bytes).expect("parse");
    let scan = parser.register_observer::<Scan>();
    parser.run_to_end().expect("run");
    let s = scan.borrow();
    println!("inspect edges: {}", s.events.len());
    for (t, idx, lp) in s.events.iter().take(20) { println!("  tick={t} ent={idx} loop={lp}"); }
}

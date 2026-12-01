// Diagnostic: does the demo expose m_bIsReloading on weapon entities, and does
// it flip during reloads? Also track m_iClip1 transitions on active weapons.

use source2_demo::prelude::*;
use std::collections::HashMap;

fn prop_bool_some(e: &Entity, name: &str) -> Option<bool> {
    match e.get_property(name) { Ok(FieldValue::Boolean(v)) => Some(*v), _ => None }
}
fn prop_i32(e: &Entity, name: &str) -> i32 {
    match e.get_property(name) {
        Ok(FieldValue::Signed32(v)) => *v,
        Ok(FieldValue::Signed16(v)) => *v as i32,
        Ok(FieldValue::Signed8(v)) => *v as i32,
        Ok(FieldValue::Unsigned32(v)) => *v as i32,
        Ok(FieldValue::Unsigned16(v)) => *v as i32,
        Ok(FieldValue::Unsigned8(v)) => *v as i32,
        _ => 0,
    }
}

#[derive(Default)]
struct Scan {
    classes: HashMap<String, u64>,
    reloading: HashMap<u32, bool>,
    events: Vec<(u32, u32, String, bool)>, // tick, handle, class, state
}
#[observer]
#[uses_all]
impl Scan {
    #[on_entity]
    fn on_entity(&mut self, ctx: &Context, event: EntityEvents, entity: &Entity) -> ObserverResult {
        if event != EntityEvents::Created { return Ok(()); }
        let name = entity.class().name().to_string();
        if name.contains("Weapon") && !name.contains("World") {
            *self.classes.entry(name.clone()).or_insert(0) += 1;
        }
        Ok(())
    }
    #[on_tick_end]
    fn on_tick(&mut self, ctx: &Context) -> ObserverResult {
        if ctx.tick() % 16 != 0 { return Ok(()); }
        for e in ctx.entities().iter() {
            let name = e.class().name().to_string();
            if !name.contains("Weapon") || name.contains("World") { continue; }
            let h = e.handle();
            let st = prop_bool_some(e, "m_bIsReloading");
            let prev = self.reloading.insert(h, st.unwrap_or(false)).unwrap_or(false);
            let cur = st.unwrap_or(false);
            if st.is_some() && prev != cur {
                self.events.push((ctx.tick(), h, format!("{} clip={}", name, prop_i32(e, "m_iClip1")), cur));
            }
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: reload-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();
    let mut classes: Vec<&String> = obs.classes.keys().collect();
    classes.sort();
    for c in classes { println!("class {}", c); }
    println!("m_bIsReloading transitions: {}", obs.events.len());
    for (t, h, n, s) in obs.events.iter().take(40) {
        println!("  tick {} handle {} {} -> {}", t, h, n, if *s { "RELOADING" } else { "done" });
    }
}

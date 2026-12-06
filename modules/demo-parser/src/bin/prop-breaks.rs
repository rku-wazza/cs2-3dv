// Diagnostic: count breakable-prop break events per round with positions.
use source2_demo::prelude::*;

fn ev_i32(ge: &GameEvent, key: &str) -> Option<i32> {
    ge.get_value(key).ok().and_then(|v| v.try_into().ok())
}
fn prop_v(e: &Entity, name: &str) -> f64 {
    match e.get_property(name) {
        Ok(FieldValue::Unsigned16(v)) => *v as f64,
        Ok(FieldValue::Unsigned8(v)) => *v as f64,
        Ok(FieldValue::Float(v)) => *v as f64,
        _ => 0.0,
    }
}
fn round1(n: f64) -> f64 { (n * 10.0).round() / 10.0 }
use std::cell::RefCell;
use std::rc::Rc;

thread_local! {
    static BREAKS: RefCell<Vec<(u32, String, i32)>> = RefCell::new(Vec::new());
}

#[derive(Default)]
struct Br;
#[observer]
#[uses_all]
impl Br {
    #[on_game_event]
    fn on_ge(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let name = ge.name().to_string();
        if matches!(name.as_str(), "break_breakable" | "broken_breakable" | "break_prop" | "entity_killed" | "door_break") {
            let idx = ev_i32(ge, "entindex").or_else(|| ev_i32(ge, "entindex_killed")).unwrap_or(-1);
            let mut pos = "(?)".to_string();
            if idx > 0 {
                if let Ok(e) = ctx.entities().get_by_index(idx as usize) {
                    let x = round1(prop_v(e, "CBodyComponent.m_cellX") * 512.0 - 16384.0 + prop_v(e, "CBodyComponent.m_vecX"));
                    let y = round1(prop_v(e, "CBodyComponent.m_cellY") * 512.0 - 16384.0 + prop_v(e, "CBodyComponent.m_vecY"));
                    let z = round1(prop_v(e, "CBodyComponent.m_cellZ") * 512.0 - 16384.0 + prop_v(e, "CBodyComponent.m_vecZ"));
                    pos = format!("({x},{y},{z})");
                }
            }
            let cls = if idx > 0 { ctx.entities().get_by_index(idx as usize).ok().map(|e| e.class().name().to_string()).unwrap_or_default() } else { String::new() };
            if cls.contains("Prop") || cls.contains("Breakable") || cls.contains("Window") || cls.contains("Door") {
                BREAKS.with(|b| b.borrow_mut().push((ctx.tick(), format!("tick={} {cls}|{pos}", ctx.tick()), idx)));
            }
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: prop-breaks <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs: Rc<RefCell<Br>> = parser.register_observer::<Br>();
    let _ = parser.run_to_end();
    drop(obs);
    BREAKS.with(|b| {
        let b = b.borrow();
        println!("total: {}", b.len());
        for e in b.iter().take(30) { println!("  {:?}", e.1); }
    });
}

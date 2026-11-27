// Diagnostic: list every distinct item name seen in item_equip/item_pickup/
// weapon_fire events containing "knife", plus whether knife attacks fire
// weapon_fire at all.
use source2_demo::prelude::*;

use std::collections::BTreeMap;

#[derive(Default)]
struct Scan {
    equip: BTreeMap<String, u64>,
    fire: BTreeMap<String, u64>,
}
#[observer]
#[uses_all]
impl Scan {
    #[on_game_event]
    fn on_ge(&mut self, _ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let name = ge.name().to_string();
        match name.as_str() {
            "item_equip" | "item_pickup" => {
                let item = ev_str(ge, "item").unwrap_or_default();
                if item.contains("knife") || item.contains("bayonet") || item.contains("dagger") {
                    *self.equip.entry(item).or_default() += 1;
                }
            }
            "weapon_fire" => {
                let item = ev_str(ge, "item").unwrap_or_default();
                *self.fire.entry(item).or_default() += 1;
            }
            _ => {}
        }
        Ok(())
    }
}
fn ev_str(ge: &GameEvent, key: &str) -> Option<String> {
    ge.get_value(key).ok().and_then(|v| TryInto::<String>::try_into(v).ok())
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: btnscan <demo.dem>");
    let bytes = std::fs::read(&path).expect("read");
    let mut parser = Parser::from_slice(&bytes).expect("parse");
    let scan = parser.register_observer::<Scan>();
    parser.run_to_end().expect("run");
    let s = scan.borrow();
    println!("== knife item_equip/pickup names:");
    for (k, v) in &s.equip { println!("  {k}: {v}"); }
    println!("== weapon_fire items (distinct {}):", s.fire.len());
    for (k, v) in &s.fire { println!("  {k}: {v}"); }
}

// Diagnostic: weapon_fire events whose weapon field mentions a knife.
use source2_demo::prelude::*;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;
thread_local! { static C: RefCell<BTreeMap<String,u64>> = RefCell::new(BTreeMap::new()); }
#[derive(Default)]
struct K;
#[observer]
#[uses_all]
impl K {
    #[on_game_event]
    fn on_ge(&mut self, _ctx: &Context, ge: &GameEvent) -> ObserverResult {
        if ge.name() != "weapon_fire" { return Ok(()); }
        let w = ge.get_value("weapon").ok().and_then(|v| TryInto::<String>::try_into(v).ok()).unwrap_or_default();
        C.with(|c| *c.borrow_mut().entry(w).or_insert(0) += 1);
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).unwrap();
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs: Rc<RefCell<K>> = parser.register_observer::<K>();
    let _ = parser.run_to_end();
    drop(obs);
    C.with(|c| {
        let mut kn = 0; let mut other = 0;
        for (n, k) in c.borrow().iter() {
            if n.contains("knife") || n.contains("bayonet") || n.contains("dagger") { kn += k; println!("knife-ish: {n}: {k}"); }
            else { other += k; }
        }
        println!("knife-ish fires: {kn}, other: {other}, distinct weapon names: {}", c.borrow().len());
        let names: Vec<String> = c.borrow().keys().cloned().collect();
        println!("all: {:?}", names);
    });
}

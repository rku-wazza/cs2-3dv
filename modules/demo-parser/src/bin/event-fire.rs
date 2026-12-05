// Diagnostic: count every FIRED game event by name.
use source2_demo::prelude::*;
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::rc::Rc;

thread_local! { static COUNTS: RefCell<BTreeMap<String, u64>> = RefCell::new(BTreeMap::new()); }

#[derive(Default)]
struct C;
#[observer]
#[uses_all]
impl C {
    #[on_game_event]
    fn on_ge(&mut self, _ctx: &Context, ge: &GameEvent) -> ObserverResult {
        COUNTS.with(|c| *c.borrow_mut().entry(ge.name().to_string()).or_insert(0) += 1);
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: event-fire <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs: Rc<RefCell<C>> = parser.register_observer::<C>();
    let _ = parser.run_to_end();
    drop(obs);
    COUNTS.with(|c| {
        for (n, k) in c.borrow().iter() {
            println!("{n}: {k}");
        }
    });
}

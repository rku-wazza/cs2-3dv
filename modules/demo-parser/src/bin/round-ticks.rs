// Diagnostic: first few round boundary events.
use source2_demo::prelude::*;
use std::cell::RefCell;
use std::rc::Rc;
thread_local! { static T: RefCell<Vec<(u32, String)>> = RefCell::new(Vec::new()); }
#[derive(Default)]
struct R;
#[observer]
#[uses_all]
impl R {
    #[on_game_event]
    fn on_ge(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let n = ge.name();
        if matches!(n, "round_start" | "round_freeze_end" | "round_officially_ended" | "round_end" | "round_postcmd" | "warmup_end" | "round_announce_match_start") {
            T.with(|t| t.borrow_mut().push((ctx.tick(), n.to_string())));
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).unwrap();
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs: Rc<RefCell<R>> = parser.register_observer::<R>();
    let _ = parser.run_to_end();
    drop(obs);
    T.with(|t| { for e in t.borrow().iter().take(14) { println!("{:?}", e); } });
}

// Diagnostic: list every entity network class present in the demo with counts.
use source2_demo::prelude::*;
use std::collections::BTreeMap;

#[derive(Default)]
struct Scan { classes: BTreeMap<String, u64> }
#[observer]
#[uses_all]
impl Scan {
    #[on_entity]
    fn on_entity(&mut self, _ctx: &Context, event: EntityEvents, entity: &Entity) -> ObserverResult {
        if event != EntityEvents::Created { return Ok(()); }
        *self.classes.entry(entity.class().name().to_string()).or_insert(0) += 1;
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: class-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();
    for (name, count) in &obs.classes { println!("{},{}", name, count); }
}

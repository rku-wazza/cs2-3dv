// Diagnostic: list pawn entity property names matching anim/pose/sequence/cycle/flags.
use source2_demo::prelude::*;
use std::collections::BTreeSet;

#[derive(Default)]
struct Scan {
    names: BTreeSet<String>,
    done: bool,
}
#[observer]
#[uses_all]
impl Scan {
    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        if self.done { return Ok(()); }
        // only inspect after a few seconds of play so all props are populated
        if ctx.tick() < 25000 { return Ok(()); }
        for e in ctx.entities().iter() {
            let name = e.class().name().to_string();
            if !name.contains("Pawn") { continue; }
            for f in e.fields() {
                let k = f.name.to_string();
                if k.contains("anim") || k.contains("Anim") || k.contains("pose") || k.contains("Pose")
                   || k.contains("sequence") || k.contains("Sequence") || k.contains("ycle") || k.contains("m_fFlags") {
                    self.names.insert(format!("{} :: {}", name, k));
                }
            }
            self.done = true;
        }
        Ok(())
    }
}
fn main() {
    let path = std::env::args().nth(1).expect("usage: prop-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();
    for n in &obs.names { println!("{}", n); }
}

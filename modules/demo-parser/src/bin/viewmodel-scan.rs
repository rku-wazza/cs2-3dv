// Diagnostic: dump per-player viewmodel settings at a few timestamps.
// CS2 replicates these on CCSPlayerPawn:
//   m_flViewmodelFOV / m_flViewmodelOffsetX / Y / Z
// Usage: viewmodel-scan <demo>
use source2_demo::prelude::*;

#[derive(Default)]
struct Scan;

fn prop_f32(e: &Entity, name: &str) -> f32 {
    match e.get_property(name) {
        Ok(FieldValue::Float(v)) => *v,
        _ => f32::NAN,
    }
}

#[observer]
#[uses_all]
impl Scan {
    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        let t = ctx.tick();
        if t != 2000 && t != 4000 && t != 8000 { return Ok(()); }
        println!("--- tick {} (~{:.0}s) ---", t, t as f32 / 64.0);
        for e in ctx.entities().iter() {
            if e.class().name() != "CCSPlayerPawn" { continue; }
            let fov = prop_f32(e, "m_flViewmodelFOV");
            let ox = prop_f32(e, "m_flViewmodelOffsetX");
            let oy = prop_f32(e, "m_flViewmodelOffsetY");
            let oz = prop_f32(e, "m_flViewmodelOffsetZ");
            if fov.is_nan() && ox.is_nan() { continue; }
            println!("pawn idx {:?} fov={:.1} offset=({:.2}, {:.2}, {:.2})", e.index(), fov, ox, oy, oz);
        }
        Ok(())
    }
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: viewmodel-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let _obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
}

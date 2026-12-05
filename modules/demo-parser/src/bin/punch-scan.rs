// Diagnostic: dump m_pCameraServices.m_vecCsViewPunchAngle (raw + decoded
// exactly like props.rs::pawn_view_punch) + m_fFlags for any pawn with
// non-zero punch. Usage: punch-scan <demo>
use source2_demo::prelude::*;

#[derive(Default)]
struct Scan {
    tick: u32,
    shown: u32,
}

#[observer]
#[uses_all]
impl Scan {
    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        self.tick = ctx.tick();
        if self.tick % 64 != 0 { return Ok(()); }
        for e in ctx.entities().iter() {
            if e.class().name() != "CCSPlayerPawn" { continue; }
            let Ok(p) = e.get_property("m_pCameraServices.m_vecCsViewPunchAngle") else { continue };
            let FieldValue::Vector3D(a) = p else { continue };
            if a[0].abs() < 0.01 && a[1].abs() < 0.01 && a[2].abs() < 0.01 { continue; }
            let flags = e.get_property("m_fFlags").map(|f| match f { FieldValue::Unsigned32(v) => *v, FieldValue::Signed32(v) => *v as u32, _ => 0u32 }).unwrap_or(0);
            let wrap = |v: f64| { let v = (v - 180.0).rem_euclid(360.0); if v > 180.0 { v - 360.0 } else { v } };
            let dec: Vec<f64> = a.iter().map(|c| { let c = *c as f64; if c.abs() < 1e-4 { 0.0 } else { wrap(c) } }).collect();
            println!("tick {} t={:.2} raw=({:.3},{:.3},{:.3}) dec=({:.2},{:.2},{:.2}) flags={}", self.tick, self.tick as f32 / 64.0, a[0], a[1], a[2], dec[0], dec[1], dec[2], flags);
            self.shown += 1;
            if self.shown >= 25 { break; }
        }
        
        Ok(())
    }
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: punch-scan <demo>");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let _obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
}

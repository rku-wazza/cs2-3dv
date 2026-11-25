// Diagnostic: dump a player's active-weapon clip/reserve transitions and the
// weapon entity's ammo-related fields, to explain the "0/2 while idle, 6/2 on
// the first recorded shot" HUD reading in 2026-era demos.
// Usage: ammo-scan <demo> <steamId> [tickFrom] [tickTo]
use source2_demo::prelude::*;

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
fn prop_u32(e: &Entity, name: &str) -> u32 {
    match e.get_property(name) {
        Ok(FieldValue::Unsigned32(v)) => *v,
        Ok(FieldValue::Unsigned16(v)) => *v as u32,
        _ => 0,
    }
}
fn prop_u64(e: &Entity, name: &str) -> u64 {
    match e.get_property(name) {
        Ok(FieldValue::Unsigned64(v)) => *v,
        Ok(FieldValue::Unsigned32(v)) => *v as u64,
        _ => 0,
    }
}

static TARGET: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
static TICK_FROM: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(1500);
static TICK_TO: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(6500);

#[derive(Default)]
struct Scan {
    last_sig: Option<String>,
    dumped_fields: bool,
}
#[observer]
#[uses_all]
impl Scan {
    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        let tick = ctx.tick();
        let tick_from = TICK_FROM.load(std::sync::atomic::Ordering::Relaxed);
        let tick_to = TICK_TO.load(std::sync::atomic::Ordering::Relaxed);
        if tick < tick_from || tick > tick_to { return Ok(()); }
        for e in ctx.entities().iter() {
            if e.class().name() != "CCSPlayerController" { continue; }
            if prop_u64(e, "m_steamID") != TARGET.load(std::sync::atomic::Ordering::Relaxed) { continue; }
            let pawn_handle = prop_u32(e, "m_hPlayerPawn");
            if pawn_handle == 0 || pawn_handle == u32::MAX { continue; }
            let Ok(pawn) = ctx.entities().get_by_handle(pawn_handle as usize) else { continue };
            let active = prop_u32(pawn, "m_pWeaponServices.m_hActiveWeapon");
            if active == 0 || active == u32::MAX { continue; }
            let Ok(weapon) = ctx.entities().get_by_handle(active as usize) else { continue };
            let class = weapon.class().name().to_string();
            let clip = prop_i32(weapon, "m_iClip1");
            let mut reserve = String::from("absent");
            if let Ok(it) = weapon.get_iter("m_pReserveAmmo") {
                let vals: Vec<i32> = it.flatten().filter_map(|v| v.try_into().ok()).collect();
                reserve = format!("{vals:?}");
            }
            let idx = (active >> 15) & 0x3FFF;
            if !self.dumped_fields && !class.contains("Knife") {
                self.dumped_fields = true;
                println!("--- {} (entity idx {}) ammo-related fields at t={:.2}:", class, idx, tick as f32 / 64.0);
                for f in weapon.fields() {
                    let k = f.name.to_string();
                    if k.to_lowercase().contains("clip") || k.to_lowercase().contains("ammo") || k.contains("Reserve") || k.contains("Magazine") {
                        let v = match weapon.get_property(&k) {
                            Ok(FieldValue::Signed32(v)) => format!("i32 {}", v),
                            Ok(FieldValue::Unsigned32(v)) => format!("u32 {}", v),
                            Ok(FieldValue::Signed16(v)) => format!("i16 {}", v),
                            Ok(FieldValue::Unsigned16(v)) => format!("u16 {}", v),
                            Ok(FieldValue::Signed8(v)) => format!("i8 {}", v),
                            Ok(FieldValue::Unsigned8(v)) => format!("u8 {}", v),
                            Ok(_) => "(other)".into(),
                            Err(_) => "(missing)".into(),
                        };
                        println!("    {} = {}", k, v);
                    }
                }
            }
            let sig = format!("clip={} reserve={}", clip, reserve);
            let heartbeat = tick % 640 == 0;
            if heartbeat { println!("HB t={:.2} entIdx={} {} clip={} reserve={}", tick as f32 / 64.0, idx, class, clip, reserve); }
            if heartbeat || self.last_sig.as_deref() != Some(sig.as_str()) {
                println!("t={:.2} entIdx={} {} clip={} reserve={}", tick as f32 / 64.0, idx, class, clip, reserve);
                self.last_sig = Some(sig);
            }
        }
        Ok(())
    }
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let path = args.get(1).expect("usage: ammo-scan <demo> <steamId> [tickFrom] [tickTo]");
    let target: u64 = args.get(2).expect("steamId").parse().expect("steamId u64");
    let tick_from: u32 = args.get(3).and_then(|s| s.parse().ok()).unwrap_or(1500);
    let tick_to: u32 = args.get(4).and_then(|s| s.parse().ok()).unwrap_or(6500);
    let f = std::fs::File::open(path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    TARGET.store(target, std::sync::atomic::Ordering::Relaxed);
    TICK_FROM.store(tick_from, std::sync::atomic::Ordering::Relaxed);
    TICK_TO.store(tick_to, std::sync::atomic::Ordering::Relaxed);
    let _obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
}

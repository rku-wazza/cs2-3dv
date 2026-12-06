// Diagnostic: watch the ENTITY STREAM for breakable-class entities —
// CBreakableProp / CFuncBreakable / CPhysicsProp / CPropDoor* / *Window* /
// *Door* — and print every Created/Updated/Deleted transition with the
// entity's origin and which break-relevant props changed (m_iHealth,
// m_bDisabled, m_fEffects / nodraw). Correlates each transition with nearby
// SOS sound events (±4 ticks) to identify the break sound hashes.
//
// Class-name matched (no hardcoded map coordinates), so it works on GOTV and
// HLTV demos alike and on any map.
//
// usage: breakable-scan <demo> [ticks|none]
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use std::collections::HashMap;

// Mirrors of the lib's props.rs readers (bins can't reach pub(crate) items).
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
fn world_coord(e: &Entity, cell: &str, vec: &str) -> f64 {
    let c = match e.get_property(cell) {
        Ok(FieldValue::Unsigned16(v)) => *v as f64,
        Ok(FieldValue::Unsigned8(v)) => *v as f64,
        _ => 0.0,
    };
    let v = match e.get_property(vec) {
        Ok(FieldValue::Float(v)) => *v as f64,
        _ => 0.0,
    };
    c * 512.0 - 16384.0 + v
}

const CLASS_KEYS: [&str; 8] = [
    "BreakableProp",
    "FuncBreakable",
    "PhysicsProp",
    "PropDoor",
    "Breakable",
    "Window",
    "Door",
    "DynamicProp",
];

fn is_breakable(name: &str) -> bool {
    CLASS_KEYS.iter().any(|k| name.contains(k))
}

#[derive(Clone, Copy, Default, PartialEq)]
struct St {
    health: i32,
    disabled: i32,
    effects: i32,
    x: f64,
    y: f64,
    z: f64,
}

#[derive(Default)]
struct Scan {
    st: HashMap<u32, St>,
    transitions: Vec<String>,
    created: Vec<(u32, String, f64, f64, f64, i32)>, // tick, class, x, y, z, health
    sos: Vec<(u32, u64)>, // (tick, hash)
}

fn origin(e: &Entity) -> (f64, f64, f64) {
    let x = world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX");
    let y = world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY");
    let z = world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
    (x, y, z)
}

#[observer]
#[uses_all]
impl Scan {
    #[on_entity]
    fn on_entity(&mut self, ctx: &Context, event: EntityEvents, entity: &Entity) -> ObserverResult {
        let name = entity.class().name().to_string();
        if !is_breakable(&name) {
            return Ok(());
        }
        let tick = ctx.tick();
        let h = entity.handle();
        if event == EntityEvents::Created {
            let (x, y, z) = origin(entity);
            let health = prop_i32(entity, "m_iHealth");
            self.created.push((tick, name.clone(), x, y, z, health));
            let (dis, fx) = self.flags(entity);
            self.st.insert(h, St { health, disabled: dis, effects: fx, x, y, z });
            return Ok(());
        }
        let prev = self.st.get(&h).copied().unwrap_or_default();
        if event == EntityEvents::Deleted {
            let (dis, fx) = self.flags(entity);
            let health = prop_i32(entity, "m_iHealth");
            self.transitions.push(format!(
                "tick {tick} DELETED  class={name} pos=({:.0},{:.0},{:.0}) health={health}{} effects={fx:#06x}",
                prev.x, prev.y, prev.z,
                if dis >= 0 { format!(" disabled={}", dis == 1) } else { " disabled=?".to_string() },
            ));
            self.st.remove(&h);
            return Ok(());
        }
        // Updated: compare against the cached state.
        let (x, y, z) = origin(entity);
        let (dis, fx) = self.flags(entity);
        let health = prop_i32(entity, "m_iHealth");
        let mut diffs: Vec<String> = Vec::new();
        if health != prev.health && health <= 0 {
            diffs.push(format!("health {}->{}", prev.health, health));
        } else if health != prev.health {
            diffs.push(format!("health {}->{}", prev.health, health));
        }
        if dis != prev.disabled {
            diffs.push(format!(
                "disabled {}->{}",
                if prev.disabled < 0 { "?".into() } else { (prev.disabled == 1).to_string() },
                if dis < 0 { "?".into() } else { (dis == 1).to_string() },
            ));
        }
        if fx != prev.effects {
            diffs.push(format!("effects {:#06x}->{:#06x}", prev.effects, fx));
        }
        let moved = (x - prev.x).abs() > 1.0 || (y - prev.y).abs() > 1.0 || (z - prev.z).abs() > 1.0;
        if !diffs.is_empty() || moved {
            self.transitions.push(format!(
                "tick {tick} UPDATED  class={name} pos=({:.0},{:.0},{:.0}) {}",
                x, y, z,
                if diffs.is_empty() { "moved".to_string() } else { diffs.join(", ") },
            ));
        }
        self.st.insert(h, St { health, disabled: dis, effects: fx, x, y, z });
        Ok(())
    }

    #[on_message]
    fn on_sos(&mut self, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
        self.sos.push((ctx.tick(), msg.soundevent_hash.unwrap_or(0) as u64));
        Ok(())
    }
}

impl Scan {
    /// (disabled as tri-state −1/0/1, m_fEffects)
    fn flags(&self, e: &Entity) -> (i32, i32) {
        let dis = match e.get_property("m_bDisabled") {
            Ok(FieldValue::Boolean(v)) => *v as i32,
            _ => -1,
        };
        let fx = match e.get_property("m_fEffects") {
            Ok(FieldValue::Signed32(v)) => *v,
            Ok(FieldValue::Unsigned32(v)) => *v as i32,
            _ => -1,
        };
        (dis, fx)
    }
}

fn main() {
    let path = std::env::args().nth(1).expect("usage: breakable-scan <demo> [ticks|none]");
    let f = std::fs::File::open(&path).unwrap();
    let mut parser = Parser::from_reader(f).unwrap();
    let obs = parser.register_observer::<Scan>();
    let _ = parser.run_to_end();
    let obs = obs.borrow();
    println!("=== {} created breakable-class entities", obs.created.len());
    let mut classes: HashMap<&str, usize> = HashMap::new();
    for (_, c, _, _, _, _) in &obs.created {
        *classes.entry(c.as_str()).or_insert(0) += 1;
    }
    for (c, n) in &classes {
        println!("  {c}: {n}");
    }
    println!("=== {} transitions", obs.transitions.len());
    for t in obs.transitions.iter().take(300) {
        println!("{t}");
    }
    // SOS hashes near each transition (±4 ticks).
    if !obs.transitions.is_empty() {
        println!("=== SOS sounds within ±4 ticks of a transition");
        let mut shown = 0;
        for line in &obs.transitions {
            let tick: u32 = line.split(' ').nth(1).and_then(|t| t.parse().ok()).unwrap_or(0);
            let near: Vec<u64> = obs
                .sos
                .iter()
                .filter(|(t, _)| t.abs_diff(tick) <= 4)
                .map(|(_, h)| *h)
                .collect();
            if !near.is_empty() {
                println!("{line}  sos={near:?}");
                shown += 1;
                if shown > 120 {
                    break;
                }
            }
        }
        println!("({shown} transitions had nearby SOS events)");
    }
}

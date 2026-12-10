//! Weapon name resolution and inventory helpers.
//!
//! The parser only ever exposes the short display labels the 2D viewer knows
//! (its `weaponIconPath` FILE table), so every raw Source 2 classname is mapped
//! to a label here, in one place. The lookup tables are plain `const` slices so
//! adding a weapon is a one-line change with no logic to touch.

use crate::collector::GrenadeKind;
use crate::props::{prop_i32, prop_u32};
use source2_demo::prelude::*;

/// Display label for the DEFAULT knives (item defs 42/59). Kept as-is: the
/// demo audio cue map, the HUD and every existing code path key on it.
const KNIFE_LABEL: &str = "Faca";

/// Per-knife display labels (CS2's official English knife names). The
/// default knives stay "Faca" on both sides — the viewmodel picks the
/// correct default-knife model by the player's team.
/// Order matters: "m9_bayonet" contains "bayonet" and "survival_bowie"
/// contains "survival", so M9 must be checked before Bayonet and Bowie
/// before Survival.
const KNIFE_TABLE: &[(&str, &str)] = &[
    ("m9", "M9 Bayonet"),
    ("butterfly", "Butterfly Knife"),
    ("karambit", "Karambit"),
    ("talon", "Talon Knife"),
    ("ursus", "Ursus Knife"),
    ("stiletto", "Stiletto Knife"),
    ("skeleton", "Skeleton Knife"),
    ("widowmaker", "Skeleton Knife"),
    ("navaja", "Navaja Knife"),
    ("gypsy", "Navaja Knife"),
    ("kukri", "Kukri Knife"),
    ("falchion", "Falchion Knife"),
    ("push", "Shadow Daggers"),
    ("daggers", "Shadow Daggers"),
    ("paracord", "Paracord Knife"),
    ("cord", "Paracord Knife"),
    ("canis", "Nomad Knife"),
    ("nomad", "Nomad Knife"),
    ("bowie", "Bowie Knife"),
    ("tactical", "Huntsman Knife"),
    ("huntsman", "Huntsman Knife"),
    ("flicflac", "Flip Knife"),
    ("flip", "Flip Knife"),
    ("gut", "Gut Knife"),
    ("knife_css", "Classic Knife"),
    ("css", "Classic Knife"),
    ("bayonet", "Bayonet Knife"),
];
/// Every distinct knife label (for the non-gun label lists).
pub(crate) const KNIFE_LABELS: &[&str] = &[
    KNIFE_LABEL,
    "M9 Bayonet", "Butterfly Knife", "Karambit", "Talon Knife", "Ursus Knife",
    "Stiletto Knife", "Skeleton Knife", "Navaja Knife", "Kukri Knife",
    "Falchion Knife", "Shadow Daggers", "Paracord Knife", "Nomad Knife",
    "Bowie Knife", "Survival Knife", "Huntsman Knife", "Flip Knife",
    "Gut Knife", "Bayonet Knife", "Classic Knife",
];
/// m_iItemDefinitionIndex -> knife label (CS2's stable item-def ids).
const KNIFE_ITEM_DEFS: &[(u32, &str)] = &[
    (500, "Bayonet Knife"),
    (503, "Gut Knife"),
    (505, "Flip Knife"),
    (506, "Classic Knife"),
    (507, "Karambit"),
    (508, "M9 Bayonet"),
    (509, "Huntsman Knife"),
    (512, "Falchion Knife"),
    (514, "Bowie Knife"),
    (515, "Butterfly Knife"),
    (516, "Shadow Daggers"),
    (517, "Paracord Knife"),
    (518, "Survival Knife"),
    (519, "Ursus Knife"),
    (520, "Navaja Knife"),
    (521, "Nomad Knife"),
    (523, "Talon Knife"),
    (525, "Skeleton Knife"),
    (526, "Kukri Knife"),
];
fn knife_label_from_item_def(idx: u32) -> Option<&'static str> {
    KNIFE_ITEM_DEFS.iter().find(|(d, _)| *d == idx).map(|(_, l)| *l)
}

/// Classname substrings that identify a knife, regardless of skin.
const KNIFE_NEEDLES: &[&str] = &[
    "knife", "bayonet", "karambit", "huntsman", "falchion", "bowie", "butterfly", "daggers",
    "navaja", "stiletto", "ursus", "talon", "paracord", "survival", "nomad", "skeleton", "kukri",
    "flip", "gut",
];

/// (classname substring -> grenade label). Labels must match the ones the viewer
/// filters/draws; checked before guns.
const GRENADE_LABELS: &[(&str, &str)] = &[
    ("hegrenade", "HE"),
    ("smokegrenade", "Smoke"),
    ("flashbang", "Flash"),
    ("incendiary", "Molotov"),
    ("incgrenade", "Molotov"),
    ("molotov", "Molotov"),
    ("decoy", "Decoy"),
];

/// (classname substring -> gun display name). Order matters: specific variants
/// come before the generic ones (e.g. `usp_silencer` before `usp`).
const GUN_LABELS: &[(&str, &str)] = &[
    ("deagle", "Deagle"),
    ("revolver", "R8 Revolver"),
    ("elite", "Dual Berettas"),
    ("fiveseven", "Five-SeveN"),
    ("glock", "Glock-18"),
    ("usp_silencer", "USP-S"),
    ("usp", "USP-S"),
    ("hkp2000", "P2000"),
    ("p250", "P250"),
    ("tec9", "Tec-9"),
    ("cz75", "CZ75-Auto"),
    ("mp5sd", "MP5-SD"),
    ("mp5", "MP5-SD"),
    ("mp7", "MP7"),
    ("mp9", "MP9"),
    ("mac10", "MAC-10"),
    ("ump", "UMP-45"),
    ("p90", "P90"),
    ("bizon", "PP-Bizon"),
    ("ak47", "AK-47"),
    ("galilar", "Galil AR"),
    ("galil", "Galil AR"),
    ("scar20", "SCAR-20"),
    ("g3sg1", "G3SG1"),
    ("ssg08", "SSG 08"),
    ("awp", "AWP"),
    ("aug", "AUG"),
    ("sg556", "SG 553"),
    ("sg553", "SG 553"),
    ("famas", "FAMAS"),
    ("m4a1_silencer", "M4A1-S"),
    ("m4a1s", "M4A1-S"),
    ("m4a4", "M4A4"),
    ("m4a1", "M4A4"),
    ("nova", "Nova"),
    ("mag7", "MAG-7"),
    ("sawedoff", "Sawed-Off"),
    ("xm1014", "XM1014"),
    ("negev", "Negev"),
    ("m249", "M249"),
    ("taser", "Zeus x27"),
    ("zeus", "Zeus x27"),
    ("c4", "C4"),
];

/// Pistol labels (secondary weapons), used to rank a player's inventory.
const PISTOL_LABELS: &[&str] = &[
    "Deagle",
    "R8 Revolver",
    "Dual Berettas",
    "Five-SeveN",
    "Glock-18",
    "USP-S",
    "P2000",
    "P250",
    "Tec-9",
    "CZ75-Auto",
];

/// Throwable labels held in the pawn inventory (no firearm).
const GRENADE_INVENTORY_LABELS: &[&str] = &["HE", "Smoke", "Flash", "Molotov", "Decoy"];

/// Inventory labels that are not a firearm, skipped when picking the main gun.
/// Labels that are not a firearm: grenades/C4/Zeus plus every knife.
const NON_GUN_LABELS: &[&str] = &["HE", "Smoke", "Flash", "Molotov", "Decoy", "C4", "Zeus x27"];
fn is_non_gun_label(label: &str) -> bool {
    NON_GUN_LABELS.contains(&label) || KNIFE_LABELS.contains(&label)
}

/// Short weapon label from a raw name (entity class or event name). Covers knives
/// (-> "Faca"), grenades and the most common weapons; the rest returns empty.
pub(crate) fn weapon_label(raw: &str) -> String {
    let s = raw.to_lowercase();
    // Dropped defuse kits: entity class CItemDefuser / CItem_Defuser, event
    // strings item_defuser. Rendered on the ground like a dropped weapon.
    if s.contains("defuser") {
        return "Defuse Kit".into();
    }
    if KNIFE_NEEDLES.iter().any(|k| s.contains(k)) {
        // The frame-active weapon entity class is a generic "CKnife" for every
        // knife; the SPECIFIC knife comes from disambiguate_weapon's
        // m_iItemDefinitionIndex lookup. Event strings (item_equip/killfeed)
        // carry the knife name directly, so map them here.
        for (needle, label) in KNIFE_TABLE {
            if s.contains(needle) {
                return (*label).into();
            }
        }
        return KNIFE_LABEL.into();
    }
    for (needle, label) in GRENADE_LABELS {
        if s.contains(needle) {
            return (*label).into();
        }
    }
    for (needle, label) in GUN_LABELS {
        if s.contains(needle) {
            return (*label).into();
        }
    }
    String::new()
}

/// Whether a `player_hurt` weapon classname is a damaging grenade: HE grenade or
/// molotov/incendiary (burn damage reports as "inferno"). Smokes/flashes/decoys
/// deal no health damage, so they never reach here.
pub(crate) fn is_utility_weapon(weapon: &str) -> bool {
    weapon.contains("hegrenade")
        || weapon.contains("inferno")
        || weapon.contains("molotov")
        || weapon.contains("incgrenade")
}

/// Grenade type from the in-flight projectile entity class.
/// Whether an entity class is something a player can hold (weapon, knife,
/// grenade, C4) or a grenade projectile. The per-frame entity pass uses this to
/// skip the map's props before touching any property.
pub(crate) fn is_item_class(class: &str) -> bool {
    class.contains("Weapon")
        || class.contains("Grenade")
        || class.contains("Knife")
        || class.starts_with("CItem")
        || class == "CC4"
        || class.starts_with("CPlantedC4")
        || class.ends_with("Projectile")
}

pub(crate) fn proj_kind(class: &str) -> Option<GrenadeKind> {
    match class {
        "CSmokeGrenadeProjectile" => Some(GrenadeKind::Smoke),
        "CMolotovProjectile" => Some(GrenadeKind::Fire),
        "CHEGrenadeProjectile" => Some(GrenadeKind::He),
        "CFlashbangProjectile" => Some(GrenadeKind::Flash),
        "CDecoyProjectile" => Some(GrenadeKind::Decoy),
        _ => None,
    }
}

/// Grenades in the pawn inventory, as short labels (HE, Smoke, Flash, ...).
pub(crate) fn grenade_inventory(ctx: &Context, pawn: &Entity) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Ok(it) = pawn.get_iter("m_pWeaponServices.m_hMyWeapons") {
        for h in it.flatten() {
            let hv: usize = match h.try_into() {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Ok(w) = ctx.entities().get_by_handle(hv) {
                let label = weapon_label(w.class().name());
                if GRENADE_INVENTORY_LABELS.contains(&label.as_str()) && !out.contains(&label) {
                    out.push(label);
                }
            }
        }
    }
    out
}

/// Entity handle for the currently equipped weapon, used to distinguish two
/// instances of the same weapon type (for example, a picked-up M4A4).
pub(crate) fn active_weapon_handle(_ctx: &Context, pawn: &Entity) -> Option<u32> {
    let handle = prop_u32(pawn, "m_pWeaponServices.m_hActiveWeapon");
    (handle != 0 && handle != u32::MAX).then_some(handle)
}

/// Resolves a pawn active weapon into the short label.
pub(crate) fn active_weapon_label(ctx: &Context, pawn: &Entity) -> String {
    let handle = prop_u32(pawn, "m_pWeaponServices.m_hActiveWeapon");
    if handle == 0 || handle == u32::MAX {
        return String::new();
    }
    match ctx.entities().get_by_handle(handle as usize) {
        Ok(w) => disambiguate_weapon(&w, weapon_label(w.class().name())),
        Err(_) => String::new(),
    }
}

/// Loaded ammunition for the currently held firearm, when an active weapon exists.
pub(crate) fn active_weapon_ammo(ctx: &Context, pawn: &Entity) -> Option<i32> {
    let handle = prop_u32(pawn, "m_pWeaponServices.m_hActiveWeapon");
    if handle == 0 || handle == u32::MAX { return None; }
    let weapon = ctx.entities().get_by_handle(handle as usize).ok()?;
    let label = disambiguate_weapon(&weapon, weapon_label(weapon.class().name()));
    if label.is_empty() || is_non_gun_label(&label) { return None; }
    // 2026-era demos encode m_iClip1 through a sign-flickering delta: an
    // entity at rest reads -N, shot frames alternate +N/-N, and the (+N, -N)
    // pair brackets one decrement (-7 with the next read +6, -6 then +5...).
    // A negative read therefore means value - 1; decode it instead of
    // clamping to 0 (which displayed a full magazine as empty 0/2).
    let clip = prop_i32(&weapon, "m_iClip1");
    Some(if clip < 0 { -clip - 1 } else { clip })
}

/// Reserve magazine count for the active gun. CS2 demos expose the post-2026
/// magazine-based reserve value through CBasePlayerWeapon.m_pReserveAmmo.
pub(crate) fn active_weapon_reserve(ctx: &Context, pawn: &Entity) -> Option<i32> {
    let handle = prop_u32(pawn, "m_pWeaponServices.m_hActiveWeapon");
    if handle == 0 || handle == u32::MAX { return None; }
    let weapon = ctx.entities().get_by_handle(handle as usize).ok()?;
    let label = disambiguate_weapon(&weapon, weapon_label(weapon.class().name()));
    if label.is_empty() || is_non_gun_label(&label) { return None; }
    weapon.get_iter("m_pReserveAmmo").ok()?.flatten().next()?.clone().try_into().ok().filter(|value: &i32| *value >= 0)
}

/// Published magazine capacities, used to seed clip tracking when GOTV omits the
/// initial m_iClip1 snapshot. Subsequent shots update the tracked clip count.
pub(crate) fn magazine_capacity(label: &str) -> Option<i32> {
    Some(match label {
        "Glock-18" => 20, "USP-S" => 12, "P2000" => 13, "Dual Berettas" => 30,
        "P250" => 13, "Five-SeveN" => 20, "Tec-9" => 18, "CZ75-Auto" => 12,
        "Deagle" | "Desert Eagle" => 7, "R8 Revolver" => 8, "AK-47" => 30, "M4A4" => 30,
        "M4A1-S" => 20, "Galil AR" => 35, "FAMAS" => 25, "SG 553" => 30,
        "AUG" => 30, "AWP" => 5, "SSG 08" => 10, "SCAR-20" | "G3SG1" => 20,
        "MP9" | "MAC-10" | "MP7" | "MP5-SD" => 30, "UMP-45" => 25,
        "P90" => 50, "PP-Bizon" => 64, "MAG-7" => 5, "Nova" => 8,
        "XM1014" | "Sawed-Off" => 7, "Negev" => 150, "M249" => 100,
        _ => return None,
    })
}

/// The player's main gun from the inventory: a primary (rifle/SMG/sniper/shotgun/MG)
/// wins outright, otherwise the first pistol carried. Empty if they only hold a
/// knife/grenades/C4/Zeus. Used to surface the stowed weapon while the knife is out.
pub(crate) fn primary_weapon(ctx: &Context, pawn: &Entity) -> String {
    let mut pistol = String::new();
    if let Ok(it) = pawn.get_iter("m_pWeaponServices.m_hMyWeapons") {
        for h in it.flatten() {
            let hv: usize = match h.try_into() {
                Ok(v) => v,
                Err(_) => continue,
            };
            if let Ok(w) = ctx.entities().get_by_handle(hv) {
                let label = disambiguate_weapon(&w, weapon_label(w.class().name()));
                if label.is_empty() || is_non_gun_label(&label) {
                    continue;
                }
                if is_pistol(&label) {
                    if pistol.is_empty() {
                        pistol = label;
                    }
                } else {
                    return label;
                }
            }
        }
    }
    pistol
}

/// Resolve weapon variants whose entity class is shared. Item definition indices:
/// 61 = USP-S, 32 = P2000, 60 = M4A1-S, 16 = M4A4.
fn disambiguate_weapon(w: &Entity, label: String) -> String {
    let definition = prop_u32(w, "m_iItemDefinitionIndex");
    match (label.as_str(), definition) {
        ("P2000", 61) => "USP-S".into(),
        ("M4A4", 60) => "M4A1-S".into(),
        // Every knife entity is a generic CKnife (except the T default); the
        // equipped knife skin only shows in the item definition index.
        ("Faca", d) => knife_label_from_item_def(d)
            .map(|l| l.to_string())
            .unwrap_or(label),
        _ => label,
    }
}

/// Whether a weapon label is a pistol (secondary), as opposed to a primary gun.
fn is_pistol(label: &str) -> bool {
    PISTOL_LABELS.contains(&label)
}

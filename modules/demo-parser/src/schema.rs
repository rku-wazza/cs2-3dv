//! Output types for the replay JSON (the `replay-schema 2D` contract).
//!
//! Plain serde structs; optional fields are skipped when empty to match the
//! shape the offline parser produced. They are built in `crate::assemble` and
//! `crate::collector`, so the types and their fields are `pub(crate)`.

use serde::Serialize;
use std::collections::HashMap;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Replay {
    pub(crate) map: String,
    pub(crate) demo_tick_rate: u32,
    pub(crate) frame_rate: u32,
    pub(crate) players: Vec<PlayerMeta>,
    pub(crate) rounds: Vec<Round>,
    /// Player connect/disconnect transitions in absolute demo ticks.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) connections: Vec<PlayerConnectionEvent>,
    pub(crate) final_score_ct: i32,
    pub(crate) final_score_t: i32,
    pub(crate) final_ct_name: String,
    pub(crate) final_t_name: String,
    /// Match pauses (tactical timeouts and admin/tech pauses), in absolute ticks.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) pauses: Vec<Pause>,
    /// The server's own SOS sound-event stream: (tick, soundevent_hash,
    /// source_entity_index, seed). Collected verbatim for future game-accurate
    /// audio; the hash -> name mapping is a later step.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) sos_sounds: Vec<(u32, u32, i32, i32)>,
    /// Animation-state samples (every ~0.5 s): (tick, steamId, sequence,
    /// cycle, seqStartTime). Collected for future character-model work.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) anim_samples: Vec<(u32, String, i32, f64, f64)>,
    pub(crate) generated_by: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundMeta {
    pub(crate) number: u32,
    pub(crate) freeze_start_tick: u32,
    pub(crate) start_tick: u32,
    pub(crate) decided_tick: u32,
    pub(crate) end_tick: u32,
    pub(crate) post_end_tick: u32,
    pub(crate) winner: Option<String>,
    pub(crate) reason: Option<String>,
    pub(crate) score_ct: i32,
    pub(crate) score_t: i32,
    pub(crate) ct_name: String,
    pub(crate) t_name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundKdaDelta {
    pub(crate) kills: i32,
    pub(crate) deaths: i32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ThrowIndexEntry {
    pub(crate) round_index: usize,
    pub(crate) round_number: u32,
    pub(crate) path: GrenadePath,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ReplaySummary {
    pub(crate) map: String,
    pub(crate) demo_tick_rate: u32,
    pub(crate) frame_rate: u32,
    pub(crate) players: Vec<PlayerMeta>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) connections: Vec<PlayerConnectionEvent>,
    pub(crate) final_score_ct: i32,
    pub(crate) final_score_t: i32,
    pub(crate) final_ct_name: String,
    pub(crate) final_t_name: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) pauses: Vec<Pause>,
    pub(crate) generated_by: String,
    pub(crate) rounds: Vec<RoundMeta>,
    pub(crate) round_kda: Vec<HashMap<String, RoundKdaDelta>>,
    pub(crate) throws: Vec<ThrowIndexEntry>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlayerConnectionEvent {
    pub(crate) tick: u32,
    pub(crate) steam_id: String,
    pub(crate) connected: bool,
}

/// A pause in the match (the game rules went into timeout / waiting-for-resume).
#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Pause {
    pub(crate) start_tick: u32,
    pub(crate) end_tick: u32,
    /// "tactical" (a team timeout) or "technical" (admin / tech pause).
    pub(crate) kind: String,
    /// Side that called a tactical timeout ("CT"/"T"); absent for technical.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) side: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlayerMeta {
    pub(crate) steam_id: String,
    pub(crate) name: String,
    pub(crate) start_side: String,
    pub(crate) comp_color: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) crosshair_code: Option<String>,
    /// The player's own viewmodel settings, replicated on the pawn
    /// (m_flViewmodelFOV + m_flViewmodelOffsetX/Y/Z). Present on 2026-era
    /// demos; these are per-player client preferences, so the viewer renders
    /// each player's throw POV with THEIR viewmodel framing.
    pub(crate) viewmodel_fov: f32,
    pub(crate) viewmodel_offset: [f32; 3],
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Round {
    pub(crate) number: u32,
    /// Freeze/buy-period start. The round timeline (frame/event `t`) is measured
    /// from here, so `t = 0` is the start of freeze time.
    pub(crate) freeze_start_tick: u32,
    /// Playable start (round goes live, after freeze time).
    pub(crate) start_tick: u32,
    /// Moment the round was decided (win-status flip). Between this and
    /// `end_tick` is the post-round period (reactions / comms).
    pub(crate) decided_tick: u32,
    /// Official end of the round (round_officially_ended).
    pub(crate) end_tick: u32,
    /// End of the round's window (start of the next round's freeze, or the last
    /// sampled tick for the final round). Covers the post-round period.
    pub(crate) post_end_tick: u32,
    pub(crate) winner: Option<String>,
    pub(crate) reason: Option<String>,
    pub(crate) score_ct: i32,
    pub(crate) score_t: i32,
    pub(crate) ct_name: String,
    pub(crate) t_name: String,
    /// Health damage per player (steamId -> total) in this round.
    pub(crate) damage: HashMap<String, i32>,
    /// Utility (HE + molotov/incendiary) health damage per player (steamId ->
    /// total) in this round. A subset of `damage`, kept separately for the
    /// utility impact view.
    pub(crate) utility_damage: HashMap<String, i32>,
    pub(crate) frames: Vec<Frame>,
    /// Per-tick transforms for raw motion playback; far smaller than full frames.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) motion: Vec<MotionFrame>,
    pub(crate) events: Vec<Event>,
    pub(crate) bomb: Vec<BombKeyframe>,
    pub(crate) grenade_paths: Vec<GrenadePath>,
    pub(crate) blinds: Vec<Blind>,
    pub(crate) defuses: Vec<Defuse>,
    pub(crate) ground_weapons: Vec<GroundWeapon>,
    /// Items picked up during the buy window. Omitted when empty (older replays).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) purchases: Vec<Purchase>,
    /// Breakable prop destructions (windows, vents, bottles). Omitted when empty
    /// (older replays).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) prop_breaks: Vec<PropBreak>,
    /// Knife attack presses this round (for the viewmodel's swing animation).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) knife_attacks: Vec<KnifeAttack>,
}

/// A knife attack press; `t` is seconds since the round freeze start.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnifeAttack {
    pub(crate) t: f64,
    pub(crate) steam_id: String,
}

/// A breakable prop entity destroyed during the round; `t` is seconds since
/// the round freeze start, position in game units.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PropBreak {
    pub(crate) t: f64,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) z: f64,
}

/// An item picked up during the buy window (a buy, a ground pickup, or a
/// teammate's drop). `t` is seconds since `freeze_start_tick` (clamped to >= 0).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Purchase {
    pub(crate) tick: u32,
    pub(crate) t: f64,
    pub(crate) steam_id: String,
    pub(crate) item: String,
}

/// A weapon/grenade dropped on the ground, shown as its icon on the map while it
/// lies there (from `start_t` until picked up or the round ends, `end_t`).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GroundWeapon {
    /// Icon label, same vocabulary as `PlayerState.weapon` (e.g. "AK-47", "Smoke").
    pub(crate) label: String,
    pub(crate) x: f64,
    pub(crate) y: f64,
    /// Height (Z), for the multi-floor level filter (mirrors players).
    pub(crate) z: f64,
    pub(crate) start_t: f64,
    pub(crate) end_t: f64,
}

/// One defuse attempt: from start to end (completed or aborted). The viewer
/// animates progress from start_t to start_t + duration (5s with kit, 10s without).
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Defuse {
    pub(crate) start_t: f64,
    pub(crate) end_t: f64,
    /// Completed (true) or interrupted (false).
    pub(crate) defused: bool,
    pub(crate) has_kit: bool,
    pub(crate) steam_id: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct Frame {
    pub(crate) tick: u32,
    pub(crate) t: f64,
    pub(crate) players: Vec<PlayerState>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct MotionFrame {
    pub(crate) tick: u32,
    pub(crate) t: f64,
    pub(crate) players: Vec<PlayerMotion>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlayerMotion {
    pub(crate) steam_id: String,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) z: f64,
    pub(crate) yaw: f64,
    pub(crate) pitch: f64,
    pub(crate) alive: bool,
    /// Crouch amount 0..1 (m_flDuckAmount), omitted while standing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) duck: Option<f64>,
    /// Authoritative scope state (CCSPlayerPawn.m_bIsScoped): Some only when
    /// the demo exposes the prop. Overrides the zoom-event simulation for the
    /// scope overlay.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) scoped: Option<bool>,
    /// Camera punch angles (degrees, pitch/yaw/roll) from
    /// m_pCameraServices.m_vecCsViewPunchAngle: Some only while any axis is
    /// non-zero (recoil/flinch active). Omitted at rest to keep msgpack tight.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) view_punch: Option<[f64; 3]>,
    /// Aim punch (degrees, pitch/yaw/roll) from
    /// m_pAimPunchServices.m_predictableBaseAngle: Some only while non-zero.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) aim_punch: Option<[f64; 3]>,
    /// Airborne state from m_fFlags bit 0: Some(true) ONLY while explicitly
    /// airborne; None when grounded or when the flag prop is absent (never a
    /// fallback 0 on a missing property).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) air: Option<bool>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PlayerState {
    pub(crate) steam_id: String,
    /// Internal entity identity used to reconcile ammo across weapon switches.
    /// Omitted from replay JSON; the viewer only needs the resolved clip count.
    #[serde(skip)]
    pub(crate) weapon_handle: u32,
    pub(crate) x: f64,
    pub(crate) y: f64,
    /// Height (Z axis, game units). Feeds the heatmap level filter on
    /// multi-floor maps (e.g. Nuke, Vertigo).
    pub(crate) z: f64,
    pub(crate) yaw: f64,
    /// Player view pitch in degrees (negative looks up), sampled from eye angles.
    pub(crate) pitch: f64,
    /// Crouch amount 0..1 (m_flDuckAmount), omitted while standing.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) duck: Option<f64>,
    /// Authoritative scope state (CCSPlayerPawn.m_bIsScoped): Some only when
    /// the demo exposes the prop. Overrides the zoom-event simulation for the
    /// scope overlay.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) scoped: Option<bool>,
    /// Camera punch (deg) while active; omitted at rest (mirrors PlayerMotion).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) view_punch: Option<[f64; 3]>,
    /// Aim punch (deg) while active; omitted at rest.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) aim_punch: Option<[f64; 3]>,
    pub(crate) health: i32,
    pub(crate) alive: bool,
    pub(crate) side: String,
    pub(crate) weapon: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) ammo: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) reserve: Option<i32>,
    /// The player's main gun stowed in the inventory (rifle/SMG/sniper/shotgun/MG,
    /// or a pistol if that's all they carry). Lets the UI keep showing the real
    /// weapon while the player has their knife out. Empty when they hold only a
    /// knife/grenades/C4/Zeus.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub(crate) primary: String,
    pub(crate) money: i32,
    /// Current equipment value (weapons + utility + armor). Sampled per frame;
    /// the economy view reads it on the first live frame of the round to derive
    /// the team's buy (eco / force / full).
    pub(crate) equip_value: i32,
    pub(crate) armor: i32,
    #[serde(skip_serializing_if = "is_false")]
    pub(crate) helmet: bool,
    #[serde(skip_serializing_if = "is_false")]
    pub(crate) defuser: bool,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub(crate) grenades: Vec<String>,
}

// Events. We flatten the types into an enum serialized by `type` (tagged), like
// the schema GameEvent (a union discriminated by `type`).
#[derive(Serialize)]
#[serde(tag = "type")]
pub(crate) enum Event {
    #[serde(rename = "kill", rename_all = "camelCase")]
    Kill {
        tick: u32,
        t: f64,
        attacker_steam_id: Option<String>,
        victim_steam_id: String,
        assister_steam_id: Option<String>,
        assisted_flash: bool,
        weapon: String,
        dominated: bool,
        revenge: bool,
        attacker_blind: bool,
        no_scope: bool,
        penetrated: bool,
        thru_smoke: bool,
        headshot: bool,
        x: f64,
        y: f64,
        z: f64,
    },
    #[serde(rename = "bomb_planted", rename_all = "camelCase")]
    BombPlanted { tick: u32, t: f64, player_steam_id: Option<String> },
    #[serde(rename = "bomb_defused", rename_all = "camelCase")]
    BombDefused { tick: u32, t: f64, player_steam_id: Option<String> },
    #[serde(rename = "bomb_exploded", rename_all = "camelCase")]
    BombExploded { tick: u32, t: f64, player_steam_id: Option<String> },
    #[serde(rename = "shot", rename_all = "camelCase")]
    Shot {
        tick: u32,
        t: f64,
        x: f64,
        y: f64,
        z: f64,
        yaw: f64,
        /// Eye pitch at the shot (degrees, negative = up): the tracer's
        /// vertical component, so shots leave the muzzle on the real ray.
        #[serde(default)]
        pitch: f64,
        weapon: String,
        /// Raw event item name (e.g. "weapon_m4a1_silencer"), so the app can
        /// tell silenced and unsilenced variants of the same gun apart.
        item: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
    },
    #[serde(rename = "grenade", rename_all = "camelCase")]
    Grenade {
        tick: u32,
        t: f64,
        kind: String,
        x: f64,
        y: f64,
        z: f64,
        /// End of the effect (s since the round start).
        end_t: f64,
    },
    #[serde(rename = "footstep", rename_all = "camelCase")]
    Footstep {
        tick: u32,
        t: f64,
        x: f64,
        y: f64,
        z: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
    },
    #[serde(rename = "equip", rename_all = "camelCase")]
    Equip {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
        weapon: String,
        x: f64,
        y: f64,
        z: f64,
    },
    #[serde(rename = "reload", rename_all = "camelCase")]
    Reload {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
        weapon: String,
        x: f64,
        y: f64,
        z: f64,
    },
    #[serde(rename = "inspect", rename_all = "camelCase")]
    Inspect {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
    },
    #[serde(rename = "pickup", rename_all = "camelCase")]
    Pickup {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
        weapon: String,
        x: f64,
        y: f64,
        z: f64,
    },
    #[serde(rename = "jump", rename_all = "camelCase")]
    Jump {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
        x: f64,
        y: f64,
        z: f64,
        /// true = landing, false = takeoff.
        land: bool,
    },
    #[serde(rename = "damage", rename_all = "camelCase")]
    Damage {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        attacker: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        victim: Option<String>,
        /// Health damage amount, paired from the same-tick player_hurt.
        #[serde(skip_serializing_if = "Option::is_none")]
        amount: Option<i32>,
        distance: f64,
        dir_x: f64,
        dir_y: f64,
        dir_z: f64,
        no_scope: bool,
        in_air: bool,
        penetrations: i32,
    },
    #[serde(rename = "zoom", rename_all = "camelCase")]
    Zoom {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
    },
    #[serde(rename = "plant_start", rename_all = "camelCase")]
    PlantStart {
        tick: u32,
        t: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        steam_id: Option<String>,
        site: u8,
        abort: bool,
    },
    #[serde(rename = "notice", rename_all = "camelCase")]
    Notice {
        tick: u32,
        t: f64,
        /// 0=round start beep 1=final beep 2=buytime ended 3=time warning.
        kind: u8,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BombKeyframe {
    pub(crate) t: f64,
    pub(crate) state: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) x: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) y: Option<f64>,
    /// Height (Z axis), for the multi-floor level filter (dropped/planted C4).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) z: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) carrier_steam_id: Option<String>,
    /// Bombsite of the planted bomb: 0 = A, 1 = B (CPlantedC4.m_nBombSite).
    /// Absent on dropped/carried keyframes and on older caches.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) site: Option<u8>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct GrenadePath {
    pub(crate) kind: String,
    pub(crate) points: Vec<GrenadePoint>,
    /// Who threw the grenade (steamId64), when resolved. Lets the grenades finder
    /// filter by player/side; null when undetermined.
    pub(crate) thrower_steam_id: Option<String>,
    /// Where it was thrown from (eye position and angles, for `setpos`). Omitted when
    /// the release could not be matched (older replays don't have it either).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) throw: Option<GrenadeThrow>,
}

/// Where a grenade was thrown from, as the game's `getpos` gives it: the eye
/// position (feet + 64 standing, + 46 crouched; a jumpthrow from its takeoff point)
/// and the raw eye angles, so `setpos x y z;setang pitch yaw 0` repeats the throw.
#[derive(Serialize, Clone)]
pub(crate) struct GrenadeThrow {
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) z: f64,
    pub(crate) pitch: f64,
    pub(crate) yaw: f64,
    pub(crate) jump: bool,
    pub(crate) crouch: bool,
}

#[derive(Serialize, Clone)]
pub(crate) struct GrenadePoint {
    pub(crate) t: f64,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) z: f64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Blind {
    pub(crate) t: f64,
    pub(crate) duration: f64,
    /// The blinded player (victim).
    pub(crate) steam_id: String,
    /// Who threw the flash, resolved from the event's attacker pawn (None when
    /// the parser could not resolve it). Lets the impact view attribute
    /// "enemies flashed" to a player.
    pub(crate) flasher_steam_id: Option<String>,
}

pub(crate) fn is_false(b: &bool) -> bool {
    !*b
}

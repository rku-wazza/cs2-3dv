//! Streaming observer (thin dispatcher): walks the demo tick by tick and
//! accumulates raw samples/events, later assembled by `crate::assemble`.
//! Focused work lives in sibling modules: `motion` (per-tick sampling at
//! tick end), `events` (game events), `voice` (voice/SOS packets), `aim`
//! (eye/punch readers). This file only owns shared state + observer wiring.
//! No `SvcUserCmds` walk on normal loads: usercmds are sparse keyframes
//! (absent on kill ticks) and walking 800k+ mostly-empty messages is waste.

use crate::props::*;
use crate::schema::{PlayerMeta, PlayerMotion, PlayerState};
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use source2_demo::proto::{CSvcMsgServerInfo, CSvcMsgVoiceData, CSvcMsgVoiceInit};
use std::collections::HashMap;


pub(crate) struct RawFrame {
    pub(crate) tick: u32,
    pub(crate) players: Vec<PlayerState>,
}

pub(crate) struct RawMotionFrame {
    pub(crate) tick: u32,
    pub(crate) players: Vec<PlayerMotion>,
}

pub(crate) enum RawEvent {
    Kill {
        tick: u32,
        attacker: Option<String>,
        victim: String,
        assister: Option<String>,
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
    Bomb {
        tick: u32,
        kind: BombKind,
        player: Option<String>,
        x: Option<f64>,
        y: Option<f64>,
        z: Option<f64>,
    },
}

#[derive(Clone, Copy)]
pub(crate) enum BombKind {
    Planted,
    Defused,
    Exploded,
}

#[derive(Clone, Copy, PartialEq)]
pub(crate) enum GrenadeKind {
    Smoke,
    Fire,
    He,
    Flash,
    Decoy,
}

impl GrenadeKind {
    pub(crate) fn as_str(self) -> &'static str {
        match self {
            GrenadeKind::Smoke => "smoke",
            GrenadeKind::Fire => "fire",
            GrenadeKind::He => "he",
            GrenadeKind::Flash => "flash",
            GrenadeKind::Decoy => "decoy",
        }
    }
    /// Fixed window (s) for instant grenades (smoke/fire use the end pair).
    pub(crate) fn instant_duration(self) -> f64 {
        match self {
            GrenadeKind::He | GrenadeKind::Decoy => 0.5,
            GrenadeKind::Flash => 0.4,
            _ => 0.0,
        }
    }
}

/// Sampled C4 state (CC4 entity): carried by someone or on the ground.
#[derive(Clone, PartialEq)]
pub(crate) enum C4Sample {
    Carried(String),
    Ground(f64, f64, f64),
}

/// A grenade release: thrower, kind, feet position, raw eye angles, crouched/in the
/// air, and the feet height at the last tick on the ground (for jumpthrows).
pub(crate) struct RawThrow {
    pub(crate) tick: u32,
    pub(crate) steam_id: String,
    pub(crate) kind: GrenadeKind,
    pub(crate) x: f64,
    pub(crate) y: f64,
    pub(crate) z: f64,
    pub(crate) pitch: f64,
    pub(crate) yaw: f64,
    pub(crate) crouched: bool,
    pub(crate) airborne: bool,
    pub(crate) ground_z: Option<f64>,
}

#[derive(Default)]
pub(crate) struct Collector {
    pub(crate) map_name: String,
    pub(crate) meta_order: Vec<String>,
    pub(crate) meta: HashMap<String, PlayerMeta>,
    /// Active-weapon debounce. CS2 demo deltas flicker m_pWeaponServices.
    /// m_hActiveWeapon between the real weapon and the knife for 1-2 samples
    /// at a time (same artifact family as the m_iClip1 sign-flicker; the
    /// mirage fixture blips USP-S<->Faca 111 times in one round, nearly all
    /// single-frame). A new label commits only after WEAPON_DEBOUNCE_SAMPLES
    /// consecutive samples agree; until then the last committed label is
    /// emitted, so the viewmodel never restarts its deploy on a blip.
    pub(crate) weapon_debounce: HashMap<String, (String, u32)>,
    /// Freeze-time start of each round (`round_start`, outside warmup). The buy
    /// period runs from here to the matching `freeze_ends` tick.
    pub(crate) round_starts: Vec<u32>,
    /// Playable start of each round (outside warmup).
    pub(crate) freeze_ends: Vec<u32>,
    /// Official round end: (tick, winner, reason) read from the game rules.
    pub(crate) official_ends: Vec<(u32, Option<String>, Option<String>)>,
    /// Round ends synthesized from the game-rules win status flipping 0 -> non-zero,
    /// captured each tick. Fallback for demos that never emit `round_officially_ended`
    /// (some tournament GOTV recordings). Same shape as `official_ends`.
    pub(crate) synth_ends: Vec<(u32, Option<String>, Option<String>)>,
    /// Last seen `m_iRoundWinStatus` (0 = round in progress), to detect the flip.
    pub(crate) prev_win_status: i32,
    /// Closed pause intervals: (start_tick, end_tick, kind, side).
    pub(crate) pauses: Vec<(u32, u32, String, Option<String>)>,
    /// Pause currently in progress: (start_tick, kind, side). None when live.
    pub(crate) pause_open: Option<(u32, String, Option<String>)>,
    /// Grenade detonations: (tick, kind, entityid, x, y) in world coords.
    pub(crate) grenade_dets: Vec<(u32, GrenadeKind, i32, f64, f64, f64)>,
    /// Smoke/fire end: (entityid, tick), matched by entityid at build time.
    pub(crate) grenade_ends: Vec<(i32, u32)>,
    /// Projectile flight points: (entity index, tick, kind, x, y).
    pub(crate) proj_points: Vec<(u32, u32, GrenadeKind, f64, f64, f64, Option<String>)>,
    /// C4 state per sampled tick (carried/on ground), for keyframes.
    pub(crate) c4_samples: Vec<(u32, C4Sample)>,
    /// Planted C4 (CPlantedC4 entity) origin samples: (tick, x, y, z, site).
    /// The planted keyframe from the bomb_planted event only knows the
    /// planter's pawn position — the entity origin is the exact bombsite spot.
    /// `site` is CPlantedC4.m_nBombSite (0 = site A, 1 = site B; the event's
    /// `site` field is the bombsite trigger entity id, not the letter).
    pub(crate) planted_c4_samples: Vec<(u32, f64, f64, f64, Option<u8>)>,
    /// Breakable prop destructions (windows, vents, bottles, doors):
    /// (tick, x, y, z) from the break_breakable / broken_breakable /
    /// break_prop game events, positioned via the destroyed entity's
    /// CBodyComponent cell origin. Deduped at assembly.
    pub(crate) prop_breaks: Vec<(u32, f64, f64, f64)>,
    /// This tick's breakable-entity deletions (see on_entity), flushed in
    /// on_tick_end: ticks that delete a whole map's worth at once are the
    /// server's round-boundary cleanup, not a break.
    pub(crate) del_buf: Vec<(u32, f64, f64, f64)>,
    /// Knife attack presses (weapon_fire of weapon_knife*): (tick, steamId).
    /// The demo has no swing-animation event; the viewer plays a knife clip
    /// on each press.
    pub(crate) knife_fires: Vec<(u32, String)>,
    /// Last pushed planted-C4 position, to dedupe per-tick samples.
    pub(crate) planted_c4_last: Option<(f64, f64, f64)>,
    /// Dropped item samples: (entity index, tick, label, x, y, z). Grouped into
    /// ground-weapon intervals at build time.
    pub(crate) ground_samples: Vec<(u32, u32, String, f64, f64, f64)>,
    /// Final round winner (the deciding one does not emit round_officially_ended).
    pub(crate) final_winner: Option<String>,
    pub(crate) final_reason: Option<String>,
    /// Per-team score (CT, T) entering each round, keyed by freeze_end tick.
    pub(crate) round_scores: HashMap<u32, (i32, i32)>,
    /// Clan name (CT, T) entering each round, keyed by freeze_end tick.
    pub(crate) round_names: HashMap<u32, (String, String)>,
    /// Final per-team score (CT, T), read at the end of the match.
    pub(crate) final_score: Option<(i32, i32)>,
    /// Final team names (CT, T), read at the end of the match.
    pub(crate) final_names: Option<(String, String)>,
    /// Damage: (tick, attacker steamId, health damage, weapon classname lowercased).
    /// The weapon lets the build split out utility damage. Aggregated per round.
    pub(crate) hurts: Vec<(u32, String, i32, String)>,
    /// Shots (tracers): (tick, x, y, yaw) of the shooter.
    pub(crate) shots: Vec<(u32, Option<String>, String, f64, f64, f64, f64, f64, String)>,
    /// Grenade releases (weapon_fire of a grenade): where the thrower stood and aimed.
    /// Attached to the matching flight path at build time, for "copy setpos".
    pub(crate) throws: Vec<RawThrow>,
    /// steamId -> height (z) of the player's feet the last tick they stood on the
    /// ground: the takeoff point of a jumpthrow (the release happens mid-air).
    pub(crate) last_ground_z: HashMap<String, f64>,
    /// Releases seen this tick: (tick, pawn handle, steamId, kind). The pawn's state
    /// is read at the end of the tick: during the event it is still the previous
    /// tick's (a jumpthrow would read as on the ground).
    pub(crate) pending_throws: Vec<(u32, u32, String, GrenadeKind)>,
    /// Shots seen this tick, refreshed at tick end: (tick, pawn handle, steamId, label, item).
    pub(crate) pending_shots: Vec<(u32, u32, String, String, String)>,
    /// Blinds: (tick, userid, duration, flasher steamId). The victim steamId comes
    /// from the userid->steam map; the flasher is resolved from the attacker pawn.
    pub(crate) blinds_raw: Vec<(u32, i32, f64, Option<String>)>,
    /// Defuse start: (tick, userid, has_kit). steamId resolved via userid.
    pub(crate) defuse_begins: Vec<(u32, i32, bool)>,
    /// Defuse end: (tick, completed). Abort = false; bomb_defused = true.
    pub(crate) defuse_ends: Vec<(u32, bool)>,
    /// userid (game event slot) -> steamId, built from events that carry both.
    pub(crate) userid_to_steam: HashMap<i32, String>,
    pub(crate) frames: Vec<RawFrame>,
    pub(crate) motion_frames: Vec<RawMotionFrame>,
    pub(crate) events: Vec<RawEvent>,
    /// Player connection transitions: (absolute tick, steam id, connected).
    pub(crate) connections: Vec<(u32, String, bool)>,
    /// `buytime_ended` ticks, used to bound each round's buy window.
    pub(crate) buytime_ends: Vec<u32>,
    /// Raw `item_pickup` acquisitions (tick, steamId, item label), filtered to the
    /// buy window at assemble time. GOTV demos lack `item_purchase`, so a buy and a
    /// pickup look alike here; the buy view reconciles them against the cash delta.
    pub(crate) purchases: Vec<(u32, String, String)>,
    /// Sound-relevant raw events the viewer schedules audio from.
    /// Footsteps: (tick, steamId, x, y, z) at the event tick.
    pub(crate) footsteps: Vec<(u32, Option<String>, f64, f64, f64)>,
    /// Weapon switches/draws: (tick, steamId, weapon label, x, y, z) from `item_equip`.
    pub(crate) equips: Vec<(u32, Option<String>, String, f64, f64, f64)>,
    /// Reloads: (tick, steamId, weapon label, x, y, z; label empty when the event
    /// carries none).
    pub(crate) reloads: Vec<(u32, Option<String>, String, f64, f64, f64)>,
    /// Inspect keypresses: (tick, owner steam). Source 2 replicates the
    /// viewmodel animgraph input on the weapon entity itself
    /// (m_bInspectPending), so inspects are recovered exactly — no usercmd
    /// delta decoding needed.
    pub(crate) inspects: Vec<(u32, Option<String>)>,
    /// Previous m_bInspectPending per weapon-entity index (edge detection).
    pub(crate) inspect_pending: HashMap<u32, bool>,
    /// Ground/bomb pickups worth a handling sound: (tick, steamId, weapon label, x, y, z).
    pub(crate) pickups: Vec<(u32, Option<String>, String, f64, f64, f64)>,
    /// Bullet impacts (bullet_damage): (tick, attacker, victim, distance,
    /// dir_x, dir_y, dir_z, no_scope, in_air, penetrations). The damage AMOUNT
    /// lives on player_hurt (paired by tick+attacker at assembly time).
    pub(crate) bullet_damages: Vec<(u32, Option<String>, Option<String>, f64, f64, f64, f64, bool, bool, i32)>,
    /// Scope in/out toggles (weapon_zoom / weapon_zoom_rifle): (tick, steamId).
    pub(crate) zooms: Vec<(u32, Option<String>)>,
    /// Bomb plant starts/aborts: (tick, steamId, site, aborted).
    pub(crate) plants: Vec<(u32, Option<String>, u8, bool)>,
    /// Round phase notices: (tick, kind) 0=start beep 1=final beep
    /// 2=buytime ended 3=round time warning.
    pub(crate) round_notices: Vec<(u32, u8)>,
    /// Jump/land transitions detected from the pawn on-ground flag:
    /// (tick, steamId, x, y, z, kind 0=jump 1=land).
    pub(crate) jumps: Vec<(u32, Option<String>, f64, f64, f64, u8)>,
    /// Previous on-ground state per steamId for jump/land detection.
    pub(crate) prev_on_ground: HashMap<String, bool>,
    /// Synthetic footstep derivation state per steamId (see on_tick_end):
    /// last horizontal pawn position and last tick ANY footstep was emitted
    /// for that player (real event or synthesized).
    pub(crate) footstep_last_pos: HashMap<String, (f64, f64)>,
    pub(crate) footstep_last_emit: HashMap<String, u32>,
    /// Horizontal distance accumulated while running, toward the next
    /// synthetic step (~110u apart, like the game's step cadence).
    pub(crate) footstep_travel: HashMap<String, f64>,
    /// Players with a bomb plant in progress (steamId -> beginplant tick):
    /// the C4 weapon switch inside this window bypasses the label debounce.
    pub(crate) plant_active: HashMap<String, u32>,
    /// Animation state samples (every ANIM_STRIDE ticks): (tick, steamId,
    /// sequence, cycle, seq_start). Collected for future character-model work.
    pub(crate) anim_samples: Vec<(u32, String, i32, f64, f64)>,
    /// The server's own SOS sound-event stream (what the game engine plays):
    /// (tick, soundevent_hash, source_entity_index, seed). Collected verbatim;
    /// the hash -> name mapping is a later step.
    pub(crate) sos_starts: Vec<(u32, u32, i32, i32)>,
    /// Pawn entity index -> steamId, refreshed every tick.
    pub(crate) pawn_to_steam: HashMap<u32, String>,
    /// Stable controller entity indices. Refresh the full entity scan only once
    /// per second, then resolve each controller directly on subsequent ticks.
    pub(crate) controller_indices: Vec<usize>,
    pub(crate) last_controller_scan: u32,
    /// Authoritative weapon-fire events, retained until assembled frame ticks and
    /// freeze windows are known: (tick, steamId, weapon label, entity handle).
    pub(crate) weapon_fires: Vec<(u32, String, String, u32)>,
    pub(crate) last_cap: u32,
    pub(crate) tick_step: u32,
    /// Total demo ticks (from the file header), used as the progress denominator.
    pub(crate) total_ticks: u32,
    /// Last tick a progress update was emitted, to throttle the callback.
    pub(crate) last_progress_tick: u32,
    /// Progress sink (used by the wasm build): `(stage, current_tick, total_ticks)`.
    /// Stage 0 = parsing, reported per-tick from `on_tick_start`; later stages are
    /// reported by `parse_all` once the tick loop is done.
    pub(crate) progress: Option<Box<dyn FnMut(u32, u32, u32)>>,
    /// Voice/comms: raw Opus packets per speaker, in absolute demo ticks.
    /// (steamId, tick, voice_level, Opus packet). Each packet is an Opus frame
    /// decodable directly (48kHz mono) in the browser; no Steam SDK needed.
    /// The voice_level (speech amplitude, from the packet itself) feeds the waveform.
    pub(crate) voice: Vec<(String, u32, f32, Vec<u8>)>,
    /// Sample rate declared in the voice packets (typically 48000).
    pub(crate) voice_sample_rate: u32,
    /// Codec declared in VoiceInit (e.g. "vaudio_speex", a legacy/misleading string;
    /// the real packet format is checked per message).
    pub(crate) voice_codec: String,
    /// Voice packets in non-OPUS format, discarded (not decodable without the
    /// Steam SDK). Kept for diagnostics only.
    pub(crate) voice_non_opus: u32,
}

pub(crate) fn steam_id_from_network_id(value: &str) -> Option<String> {
    let value = value.trim();
    if let Ok(id) = value.parse::<u64>() {
        return (id >= 76_561_197_960_265_728).then(|| id.to_string());
    }
    if value.starts_with("STEAM_") {
        let mut parts = value.rsplit(':');
        let account = parts.next()?.parse::<u64>().ok()?;
        let auth = parts.next()?.parse::<u64>().ok()?;
        return Some((76_561_197_960_265_728u64 + account * 2 + auth).to_string());
    }
    if value.starts_with("[U:1:") && value.ends_with(']') {
        let account = value[5..value.len() - 1].parse::<u64>().ok()?;
        return Some((76_561_197_960_265_728u64 + account).to_string());
    }
    None
}

/// steamId of a pawn referenced by an event handle (userid_pawn etc.).
pub(crate) fn steam_from_pawn_handle(c: &Collector, ctx: &Context, handle: i32) -> Option<String> {
    let h = handle as u32 as usize;
    let pawn = ctx.entities().get_by_handle(h).ok()?;
    c.pawn_to_steam.get(&pawn.index()).cloned()
}

/// Feet position of a pawn entity.
pub(crate) fn pawn_position(pawn: &Entity) -> (f64, f64, f64) {
    (
        round1(world_coord(pawn, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX")),
        round1(world_coord(pawn, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY")),
        round1(world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ")),
    )
}

impl Collector {
    /// Feet position of a player's current pawn, resolved through the
    /// pawn -> steam map refreshed every tick. Fallback for game events that do
    /// not carry a usable pawn handle (the viewer needs positions for the
    /// distance/pan model of footstep and handling sounds).
    pub(crate) fn position_of_steam(&self, ctx: &Context, steam: &str) -> Option<(f64, f64, f64)> {
        for (idx, s) in &self.pawn_to_steam {
            if s == steam {
                if let Ok(p) = ctx.entities().get_by_index(*idx as usize) {
                    return Some(pawn_position(&p));
                }
            }
        }
        None
    }
}


#[observer]
#[uses_all]
impl Collector {
    #[on_message]
    fn on_sos_start(&mut self, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
        crate::voice::on_sos_start(self, ctx, msg)
    }

    #[on_message]
    fn on_server_info(&mut self, _ctx: &Context, msg: CSvcMsgServerInfo) -> ObserverResult {
        if let Some(m) = msg.map_name {
            if !m.is_empty() {
                self.map_name = m.rsplit('/').next().unwrap_or(&m).to_string();
            }
        }
        Ok(())
    }

    #[on_message]
    fn on_voice_init(&mut self, ctx: &Context, msg: CSvcMsgVoiceInit) -> ObserverResult {
        crate::voice::on_voice_init(self, ctx, msg)
    }

    #[on_message]
    fn on_voice_data(&mut self, ctx: &Context, msg: CSvcMsgVoiceData) -> ObserverResult {
        crate::voice::on_voice_data(self, ctx, msg)
    }

    // Breakables that break mid-round delete themselves from the entity
    // stream (see tick-end flush below).
    #[on_entity]
    fn on_entity(&mut self, ctx: &Context, event: EntityEvents, entity: &Entity) -> ObserverResult {
        if event != EntityEvents::Deleted {
            return Ok(());
        }
        let name = entity.class().name();
        let is_breakable = ["BreakableProp", "FuncBreakable", "PhysicsProp", "PropDoor",
            "Breakable", "Window", "Door", "DynamicProp"]
            .iter()
            .any(|k| name.contains(k));
        if !is_breakable {
            return Ok(());
        }
        let x = round1(world_coord(entity, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
        let y = round1(world_coord(entity, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
        let z = round1(world_coord(entity, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
        self.del_buf.push((ctx.tick(), x, y, z));
        Ok(())
    }

    #[on_tick_start]
    fn on_tick_start(&mut self, ctx: &Context) -> ObserverResult {
        // Motion/full-frame sampling moved to tick end (see `motion`): tick N
        // must carry tick N's post-shot eye angles and punch, not lag one tick.
        let _ = ctx;
        Ok(())
    }

    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
        if ctx.tick() == u32::MAX {
            return Ok(());
        }
        // Flush this tick's breakable deletions: a handful at once is a
        // break (or a few in one explosion); dozens at one tick is the
        // server deleting the map's props at a round boundary — skip that.
        if self.del_buf.len() > 6 {
            self.del_buf.clear();
        } else {
            self.prop_breaks.append(&mut self.del_buf);
        }
        // Jump/land transitions from the pawn's on-ground flag (the demo has no
        // jump game event) and periodic animation-state samples.
        let tick = ctx.tick();
        for &index in &self.controller_indices {
            let Ok(ctrl) = ctx.entities().get_by_index(index) else { continue };
            let handle = prop_u32(ctrl, "m_hPlayerPawn");
            let Ok(pawn) = ctx.entities().get_by_handle(handle as usize) else { continue };
            let steam = prop_u64(ctrl, "m_steamID");
            if steam == 0 { continue; }
            let steam = steam.to_string();
            let on_ground = prop_i32(pawn, "m_fFlags") & 1 != 0;
            match self.prev_on_ground.insert(steam.clone(), on_ground) {
                Some(prev) if prev != on_ground => {
                    let (x, y, z) = pawn_position(pawn);
                    self.jumps.push((tick, Some(steam.clone()), x, y, z, if on_ground { 1 } else { 0 }));
                }
                _ => {}
            }
            // Synthetic footsteps: CS2 demos rarely emit player_footstep for
            // normal running (jumps work because they derive from m_fFlags).
            // While alive, on ground and running (horizontal speed > ~135 u/s,
            // not walking/crouched), emit a step every ~110u of travel
            // (~0.34s at run speed) — but only when the real event stream has
            // been quiet for this player for at least one cadence interval.
            let alive = prop_i32(pawn, "m_iHealth") > 0;
            let walking = prop_bool(pawn, "m_bIsWalking");
            let ducked = prop_bool(pawn, "m_pMovementServices.m_bDucked");
            let (x, y, z) = pawn_position(pawn);
            let prev_pos = self.footstep_last_pos.insert(steam.clone(), (x, y));
            let last_emit = self.footstep_last_emit.get(&steam).copied();
            if !alive {
                self.footstep_travel.remove(&steam);
            } else if let Some((px, py)) = prev_pos {
                let dist = (x - px).hypot(y - py);
                if dist >= FOOTSTEP_TELEPORT {
                    // Respawn/teleport: never emit a step across the jump.
                    self.footstep_travel.remove(&steam);
                } else if on_ground && !walking && !ducked && dist > 0.0 {
                    let speed = dist * TICK_RATE_HZ; // units/second
                    let travel = self.footstep_travel.entry(steam.clone()).or_insert(0.0);
                    if speed > FOOTSTEP_RUN_SPEED {
                        *travel += dist;
                        let quiet = last_emit.map_or(true, |lt| tick > lt && tick - lt >= FOOTSTEP_MIN_TICKS);
                        if *travel >= FOOTSTEP_DIST && quiet {
                            *travel = 0.0;
                            self.footstep_last_emit.insert(steam.clone(), tick);
                            self.footsteps.push((tick, Some(steam.clone()), x, y, z));
                        }
                    } else {
                        // Slow/walking: the cadence restarts when they run.
                        *travel = 0.0;
                    }
                }
            }
            if tick % ANIM_STRIDE == 0 {
                self.anim_samples.push((
                    tick,
                    steam,
                    prop_i32(pawn, "CBodyComponent.m_animationController.m_hSequence"),
                    prop_f32(pawn, "CBodyComponent.m_animationController.m_flSeqFixedCycle") as f64,
                    prop_f32(pawn, "CBodyComponent.m_animationController.m_flSeqStartTime") as f64,
                ));
            }
        }

        crate::motion::flush_pending(self, ctx);
        crate::motion::on_tick_end_sample(self, ctx)
    }

    #[on_game_event]
    fn on_game_event(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        crate::events::on_game_event(self, ctx, ge)
    }
}

pub(crate) const WEAPON_DEBOUNCE_SAMPLES: u32 = 3;
/// How many demo ticks between parse-progress callbacks (throttle).
pub(crate) const PROGRESS_TICK_INTERVAL: u32 = 512;
/// Animation-state sampling stride in demo ticks (~0.5 s at 64 tps).
pub(crate) const ANIM_STRIDE: u32 = 32;
/// Synthetic footstep derivation constants (see motion tick-end flush).
pub(crate) const TICK_RATE_HZ: f64 = 64.0;
pub(crate) const FOOTSTEP_DIST: f64 = 85.0;
pub(crate) const FOOTSTEP_RUN_SPEED: f64 = 135.0;
pub(crate) const FOOTSTEP_MIN_TICKS: u32 = 22;
pub(crate) const FOOTSTEP_TELEPORT: f64 = 500.0;
/// C4 plant window (~3.2 s at 64 tps); C4 label bypasses weapon debounce here.
pub(crate) const PLANT_WINDOW_TICKS: u32 = 3 * 64 + 32;

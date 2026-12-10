//! Streaming observer: walks the demo tick by tick and accumulates raw samples
//! and events, later assembled into the `Replay` by `crate::assemble`.

use crate::props::*;
use crate::schema::{PlayerMeta, PlayerMotion, PlayerState};
use crate::weapons::*;
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use source2_demo::proto::{CSvcMsgServerInfo, CSvcMsgVoiceData, CSvcMsgVoiceInit};
use std::collections::HashMap;

/// Consecutive samples a new active-weapon label must hold before it is
/// committed (see `weapon_debounce`). At ~32 fps this is ~94 ms, well below
/// any real switch and above every observed flicker blip.
const WEAPON_DEBOUNCE_SAMPLES: u32 = 3;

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
    /// Planted C4 (CPlantedC4 entity) origin samples: (tick, x, y, z). The
    /// planted keyframe from the bomb_planted event only knows the planter's
    /// pawn position — the entity origin is the exact bombsite spot.
    pub(crate) planted_c4_samples: Vec<(u32, f64, f64, f64)>,
    /// Breakable prop destructions (windows, vents, bottles, doors):
    /// (tick, x, y, z) from the break_breakable / broken_breakable /
    /// break_prop game events, positioned via the destroyed entity's
    /// CBodyComponent cell origin. Deduped at assembly.
    pub(crate) prop_breaks: Vec<(u32, f64, f64, f64)>,
    /// This tick's breakable-entity deletions (see on_entity), flushed in
    /// on_tick_end: ticks that delete a whole map's worth at once are the
    /// server's round-boundary cleanup, not a break.
    del_buf: Vec<(u32, f64, f64, f64)>,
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
    prev_on_ground: HashMap<String, bool>,
    /// Synthetic footstep derivation state per steamId (see on_tick_end):
    /// last horizontal pawn position and last tick ANY footstep was emitted
    /// for that player (real event or synthesized).
    footstep_last_pos: HashMap<String, (f64, f64)>,
    footstep_last_emit: HashMap<String, u32>,
    /// Horizontal distance accumulated while running, toward the next
    /// synthetic step (~110u apart, like the game's step cadence).
    footstep_travel: HashMap<String, f64>,
    /// Players with a bomb plant in progress (steamId -> beginplant tick):
    /// the C4 weapon switch inside this window bypasses the label debounce.
    plant_active: HashMap<String, u32>,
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

fn steam_id_from_network_id(value: &str) -> Option<String> {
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
fn steam_from_pawn_handle(c: &Collector, ctx: &Context, handle: i32) -> Option<String> {
    let h = handle as u32 as usize;
    let pawn = ctx.entities().get_by_handle(h).ok()?;
    c.pawn_to_steam.get(&pawn.index()).cloned()
}

/// Feet position of a pawn entity.
fn pawn_position(pawn: &Entity) -> (f64, f64, f64) {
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
    // The map name comes in ServerInfo, right at the start of the demo.
    /// The server's own SOS sound-event stream (what the game engine actually
    /// plays, including each event's variant/pitch seed). Collected verbatim:
    /// the hash -> name mapping and playback are a later step, the data is the
    /// hard part.
    #[on_message]
    fn on_sos_start(&mut self, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
        self.sos_starts.push((
            ctx.tick(),
            msg.soundevent_hash.unwrap_or(0),
            msg.source_entity_index.unwrap_or(-1),
            msg.seed.unwrap_or(0),
        ));
        Ok(())
    }

    #[on_message]
    fn on_server_info(&mut self, _ctx: &Context, msg: CSvcMsgServerInfo) -> ObserverResult {
        if let Some(m) = msg.map_name {
            if !m.is_empty() {
                // May arrive as a path (e.g. "workshop/123/de_x"); keep just the name.
                self.map_name = m.rsplit('/').next().unwrap_or(&m).to_string();
            }
        }
        Ok(())
    }

    // Voice codec declaration, once at signon. The string is legacy
    // ("vaudio_speex") and does not reflect the real format; kept for diagnostics only.
    #[on_message]
    fn on_voice_init(&mut self, _ctx: &Context, msg: CSvcMsgVoiceInit) -> ObserverResult {
        if let Some(codec) = msg.codec {
            if !codec.is_empty() {
                self.voice_codec = codec;
            }
        }
        Ok(())
    }

    // Each svc_VoiceData carries a snippet of a player speaking. In current CS2 the
    // format is OPUS (48kHz mono, one packet per message). We store the raw packet
    // by steamId (= xuid) and absolute tick, for the browser to decode and sync.
    #[on_message]
    fn on_voice_data(&mut self, ctx: &Context, msg: CSvcMsgVoiceData) -> ObserverResult {
        let tick = ctx.tick();
        if tick == u32::MAX {
            return Ok(());
        }
        let audio = match msg.audio {
            Some(a) => a,
            None => return Ok(()),
        };
        // VOICEDATA_FORMAT_OPUS = 2. Other formats (STEAM/ENGINE) would need the
        // Steam SDK to decode, so we just count and ignore them.
        if audio.format != Some(2) {
            self.voice_non_opus += 1;
            return Ok(());
        }
        let data = match audio.voice_data {
            Some(d) if !d.is_empty() => d,
            _ => return Ok(()),
        };
        if let Some(sr) = audio.sample_rate {
            if sr != 0 {
                self.voice_sample_rate = sr;
            }
        }
        // The xuid is the speaker steamID64, same identifier as gameplay.
        let steam = match msg.xuid {
            Some(x) if x != 0 => x.to_string(),
            _ => return Ok(()),
        };
        // Speech amplitude in this packet (feeds the timeline waveform).
        let level = audio.voice_level.unwrap_or(0.0);
        self.voice.push((steam, tick, level, data));
        Ok(())
    }

    // Breakables that break mid-round delete themselves from the entity
    // stream (vent, window panels, doors — CDynamicProp/CBreakable/CPhysicsProp
    // classes). GOTV demos of some builds also fire entity_killed for the
    // same break (deduped at assembly by the tick+pos key); others, like the
    // Valve-server matches, fire neither — this observer is what catches them.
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

    #[on_tick_end]
    fn on_tick_end(&mut self, ctx: &Context) -> ObserverResult {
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
        for (tick, handle, steam_id, kind) in std::mem::take(&mut self.pending_throws) {
            let Ok(p) = ctx.entities().get_by_handle(handle as usize) else { continue };
            let (pitch, yaw) = pawn_eye_angles(p);
            self.throws.push(RawThrow {
                tick,
                kind,
                x: world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"),
                y: world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"),
                z: world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"),
                pitch,
                yaw,
                crouched: prop_bool(p, "m_pMovementServices.m_bDucked"),
                airborne: prop_i32(p, "m_fFlags") & 1 == 0,
                ground_z: self.last_ground_z.get(&steam_id).copied(),
                steam_id,
            });
        }
        Ok(())
    }

    #[on_tick_start]
    fn on_tick_start(&mut self, ctx: &Context) -> ObserverResult {
        let tick = ctx.tick();
        if tick == u32::MAX {
            return Ok(());
        }

        // Emit throttled parse progress (stage 0) so the UI can show a real bar.
        if self.total_ticks > 0
            && tick.wrapping_sub(self.last_progress_tick) >= PROGRESS_TICK_INTERVAL
        {
            self.last_progress_tick = tick;
            let total = self.total_ticks;
            if let Some(cb) = self.progress.as_mut() {
                cb(0, tick.min(total), total);
            }
        }

        // Controller indices remain stable while connected. Refresh their list once
        // per second, but resolve pawn handles every tick because pawns can respawn.
        if self.controller_indices.is_empty()
            || tick.wrapping_sub(self.last_controller_scan) >= 64
        {
            self.controller_indices.clear();
            for ctrl in ctx.entities().iter() {
                if ctrl.class().name() == "CCSPlayerController" {
                    self.controller_indices.push(ctrl.index() as usize);
                }
            }
            self.last_controller_scan = tick;
        }
        self.pawn_to_steam.clear();
        for &index in &self.controller_indices {
            let Ok(ctrl) = ctx.entities().get_by_index(index) else { continue; };
            let handle = prop_u32(ctrl, "m_hPlayerPawn");
            if let Ok(pawn) = ctx.entities().get_by_handle(handle as usize) {
                let steam = prop_u64(ctrl, "m_steamID");
                if steam != 0 {
                    self.pawn_to_steam.insert(pawn.index(), steam.to_string());
                    // FL_ONGROUND (bit 0 of m_fFlags): remember the feet height, so a
                    // jumpthrow's setpos can use the takeoff point.
                    if prop_i32(pawn, "m_fFlags") & 1 != 0 {
                        let z = world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
                        self.last_ground_z.insert(steam.to_string(), z);
                    }
                }
            }
        }

        // Detect round ends from the game-rules win status (every tick, not just
        // sampled frames). m_iRoundWinStatus is 0 while the round is live and flips
        // to the winning side's team number the instant the round is decided, then
        // resets to 0 at the next freeze. Recording the 0 -> non-zero flip gives an
        // authoritative, side-switch-immune winner per round. Used as a fallback for
        // demos with no `round_officially_ended` event; see build below.
        let win_status = gamerules_i32(ctx, "m_pGameRules.m_iRoundWinStatus").unwrap_or(0);
        if win_status != 0 && self.prev_win_status == 0 && !in_warmup(ctx) {
            let winner = side_of(win_status).map(|s| s.to_string());
            let reason =
                gamerules_i32(ctx, "m_pGameRules.m_eRoundWinReason").map(|r| r.to_string());
            self.synth_ends.push((tick, winner, reason));
        }
        self.prev_win_status = win_status;

        // Pause/timeout tracking (every tick). The game rules expose tactical
        // timeouts (per side) and an admin/tech pause (match waiting for resume);
        // we record [start, end] intervals, opening one on the live -> paused edge
        // and closing it on the paused -> live edge.
        match (pause_state(ctx), self.pause_open.is_some()) {
            (Some((kind, side)), false) => {
                self.pause_open = Some((tick, kind.to_string(), side));
            }
            (None, true) => {
                let (start, kind, side) = self.pause_open.take().unwrap();
                self.pauses.push((start, tick, kind, side));
            }
            _ => {}
        }

        // Capture compact transforms each tick, but retain inventory/health/etc.
        // only at the lower full-state rate. This keeps raw motion responsive
        // without serializing the entire player state every demo tick.
        let capture_full = self.last_cap == 0 || tick.wrapping_sub(self.last_cap) >= self.tick_step;
        if capture_full { self.last_cap = tick; }
        let mut motion_players = Vec::with_capacity(10);
        let mut players = if capture_full { Vec::with_capacity(10) } else { Vec::new() };
        let controller_indices = self.controller_indices.clone();
        for index in controller_indices {
            let Ok(ctrl) = ctx.entities().get_by_index(index) else { continue; };
            let steam = prop_u64(ctrl, "m_steamID");
            if steam == 0 {
                continue;
            }
            // Skip coaches: they own a CCSPlayerController and a pawn that is
            // stuck on a playing team (CT/T), but the controller itself sits on
            // the spectator team (m_iTeamNum == 1). Real players have the
            // controller on the same playing side as their pawn. Gating on the
            // controller's team drops the coach, who would otherwise show up as
            // a 6th "player" permanently dead at a fixed spot.
            if side_of(prop_i32(ctrl, "m_iTeamNum")).is_none() {
                continue;
            }
            let steam_id = steam.to_string();
            let handle = prop_u32(ctrl, "m_hPlayerPawn");
            let pawn = match ctx.entities().get_by_handle(handle as usize) {
                Ok(p) => p,
                Err(_) => continue,
            };
            let team = prop_i32(pawn, "m_iTeamNum");
            let side = match side_of(team) {
                Some(s) => s,
                None => continue,
            };

            let (pitch, yaw) = pawn_eye_angles(pawn);
            let x = round1(world_coord(pawn, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
            let y = round1(world_coord(pawn, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
            let z = round1(world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
            // Crouch amount: the animated duck blend (0 standing, 1 fully
            // crouched); fall back to the boolean duck state when the float
            // property is absent from this demo's network schema.
            let duck_raw = prop_f32(pawn, "m_pMovementServices.m_flDuckAmount");
            let duck_val = if !duck_raw.is_nan() { (duck_raw as f64).clamp(0.0, 1.0) } else if prop_bool(pawn, "m_pMovementServices.m_bDucked") { 1.0 } else { 0.0 };
            let duck = if duck_val > 0.01 { Some((duck_val * 100.0).round() / 100.0) } else { None };
            // Authoritative scope state straight off the pawn (zoom toggle
            // events alone miss unscopes that happen without an event, e.g.
            // bolt-action fire on some demo builds). None when the demo's
            // network schema predates the prop.
            let scoped = prop_bool_some(pawn, "m_bIsScoped");
            // Camera punch (recoil/flinch) + airborne flag, both optional:
            // absent from old schemas or at rest -> None, keeping msgpack
            // compact and old parses backward-compatible.
            let view_punch = pawn_view_punch(pawn);
            let air = match pawn.get_property("m_fFlags") {
                Ok(FieldValue::Unsigned32(f)) => ((f & 1) == 0).then_some(true),
                Ok(FieldValue::Signed32(f)) => ((f & 1) == 0).then_some(true),
                _ => None,
            };
            motion_players.push(PlayerMotion { steam_id: steam_id.clone(), x, y, z, yaw: round1(yaw), pitch: round1(pitch), alive: prop_i32(pawn, "m_lifeState") == 0, duck, scoped, view_punch, air });
            if !capture_full { continue; }

            // Metadata (name + starting side) the first time we see the player.
            let comp_color = prop_i32(ctrl, "m_iCompTeammateColor");
            let crosshair_code = prop_string(ctrl, "m_szCrosshairCodes");
            // The player's own viewmodel settings live on the pawn and are
            // constant through the match (the viewmodel panel cvars).
            let viewmodel_fov = prop_f32(pawn, "m_flViewmodelFOV");
            let viewmodel_offset = [
                prop_f32(pawn, "m_flViewmodelOffsetX"),
                prop_f32(pawn, "m_flViewmodelOffsetY"),
                prop_f32(pawn, "m_flViewmodelOffsetZ"),
            ];
            if !self.meta.contains_key(&steam_id) {
                let name = ev_name(ctrl);
                self.meta_order.push(steam_id.clone());
                self.meta.insert(
                    steam_id.clone(),
                    PlayerMeta { steam_id: steam_id.clone(), name, start_side: side.into(), comp_color, crosshair_code, viewmodel_fov, viewmodel_offset },
                );
            } else if let Some(m) = self.meta.get_mut(&steam_id) {
                // Color is assigned a bit after connect; keep the last valid value.
                if comp_color >= 0 {
                    m.comp_color = comp_color;
                }
                if crosshair_code.is_some() {
                    m.crosshair_code = crosshair_code;
                }
                if !viewmodel_fov.is_nan() {
                    m.viewmodel_fov = viewmodel_fov;
                    m.viewmodel_offset = viewmodel_offset;
                }
            }

            let raw_weapon = active_weapon_label(ctx, pawn);
            // The C4 draw is part of the plant animation: inside the plant
            // window the label must land on its exact tick, not 3 samples
            // late, so the plant_c4 viewmodel anim starts with the motion.
            let plant_window = self.plant_active.get(&steam_id).is_some_and(|t| {
                tick.saturating_sub(*t) < PLANT_WINDOW_TICKS
            });
            let weapon = {
                let entry = self.weapon_debounce.entry(steam_id.clone()).or_insert((raw_weapon.clone(), 0));
                if raw_weapon == "C4" && plant_window {
                    // Plant window: the C4 draw lands immediately (it is part
                    // of the plant animation), bypassing the debounce.
                    *entry = (raw_weapon.clone(), 0);
                } else if entry.0 == raw_weapon {
                    entry.1 = 0;
                } else {
                    entry.1 += 1;
                    if entry.1 >= WEAPON_DEBOUNCE_SAMPLES {
                        *entry = (raw_weapon.clone(), 0);
                    }
                }
                entry.0.clone()
            };
            let reserve = active_weapon_reserve(ctx, pawn);
            let weapon_handle = active_weapon_handle(ctx, pawn).unwrap_or(0);
            let ammo = active_weapon_ammo(ctx, pawn);
            players.push(PlayerState {
                steam_id,
                weapon_handle,
                x,
                y,
                z,
                yaw: round1(yaw),
                pitch: round1(pitch),
                duck,
                scoped,
                health: prop_i32(pawn, "m_iHealth"),
                alive: prop_i32(pawn, "m_lifeState") == 0,
                side: side.into(),
                weapon,
                ammo,
                reserve,
                primary: primary_weapon(ctx, pawn),
                money: prop_i32(ctrl, "m_pInGameMoneyServices.m_iAccount"),
                equip_value: prop_i32(pawn, "m_unCurrentEquipmentValue"),
                armor: prop_i32(pawn, "m_ArmorValue"),
                helmet: prop_bool(pawn, "m_pItemServices.m_bHasHelmet"),
                defuser: prop_bool(pawn, "m_pItemServices.m_bHasDefuser"),
                grenades: grenade_inventory(ctx, pawn),
            });
        }
        self.motion_frames.push(RawMotionFrame { tick, players: motion_players });
        if !capture_full { return Ok(()); }
        self.frames.push(RawFrame { tick, players });

        // Gather projectile, C4, and dropped-item state in one entity pass per
        // sampled frame. Previously this traversed the full entity table three times.
        let mut c4_seen = false;
        for e in ctx.entities().iter() {
            let cls = e.class().name();
            // Everything below is about entities a player can hold: weapons,
            // knives, grenades, C4 and the grenade projectiles. Skipping the
            // map's other entities up front avoids a property lookup and a
            // classname lowercase per entity, on every sampled frame.
            if !is_item_class(cls) {
                continue;
            }
            // Inspect edges first: every held item (weapon, knife, C4,
            // grenades) carries m_bInspectPending; it flips true the tick the
            // player presses the inspect key and stays true until the
            // inspect is cancelled/finished. Sampled frames (a few per second)
            // are far denser than any inspect, so no edge is missed.
            if let Ok(FieldValue::Boolean(pending)) = e.get_property("m_bInspectPending") {
                let prev = self.inspect_pending.insert(e.index(), *pending);
                if *pending && prev != Some(true) {
                    let owner = prop_u32(e, "m_hOwnerEntity");
                    let steam = ctx
                        .entities()
                        .get_by_handle(owner as usize)
                        .ok()
                        .and_then(|p| self.pawn_to_steam.get(&p.index()).cloned());
                    if steam.is_some() {
                        self.inspects.push((tick, steam));
                    }
                }
            }
            if let Some(kind) = proj_kind(cls) {
                let x = world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX");
                let y = world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY");
                let z = world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
                // Resolve the thrower now, while pawn_to_steam is valid for this
                // round (the map is cleared each round). Stored per point;
                // arc assembly takes the first known thrower of the segment.
                let thrower = steam_from_pawn_handle(self, ctx, prop_u32(e, "m_hThrower") as i32);
                self.proj_points
                    .push((e.index(), tick, kind, round1(x), round1(y), round1(z), thrower));
            }
            // C4 state: planted/gone keyframes are recorded from events; this samples
            // the carried or dropped entity while it remains a CC4.
            if cls == "CC4" && !c4_seen {
                c4_seen = true;
                let owner = prop_u32(e, "m_hOwnerEntity");
                let sample = match ctx.entities().get_by_handle(owner as usize) {
                    Ok(o) => match self.pawn_to_steam.get(&o.index()) {
                        Some(s) => Some(C4Sample::Carried(s.clone())),
                        None => None,
                    },
                    Err(_) => Some(C4Sample::Ground(
                        round1(world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX")),
                        round1(world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY")),
                        round1(world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ")),
                    )),
                };
                if let Some(sample) = sample { self.c4_samples.push((tick, sample)); }
            }
            // Planted bomb: its own entity with the exact bombsite origin.
            // The bomb_planted event only reports the planter pawn position,
            // so prefer this when assembling planted keyframes.
            if cls == "CPlantedC4" {
                let x = world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX");
                let y = world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY");
                if x != 0.0 || y != 0.0 {
                    let z = world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
                    let sample = (round1(x), round1(y), round1(z));
                    if self.planted_c4_last != Some(sample) {
                        self.planted_c4_last = Some(sample);
                        self.planted_c4_samples.push((tick, sample.0, sample.1, sample.2));
                    }
                }
            }
            // Dropped weapons/grenades on the ground; projectiles are handled above.
            if cls.ends_with("Projectile") {
                continue;
            }
            let label = weapon_label(cls);
            if label.is_empty() || label == "C4" || label == "Faca" {
                continue;
            }
            let owner = prop_u32(e, "m_hOwnerEntity");
            let on_ground = match ctx.entities().get_by_handle(owner as usize) {
                Ok(o) => !self.pawn_to_steam.contains_key(&o.index()),
                Err(_) => true,
            };
            if !on_ground {
                continue;
            }
            let x = world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX");
            let y = world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY");
            // (0,0) is the sentinel for an unpositioned (held/just-created) item.
            if x == 0.0 && y == 0.0 {
                continue;
            }
            let z = world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
            self.ground_samples.push((
                e.index() as u32,
                tick,
                label,
                round1(x),
                round1(y),
                round1(z),
            ));
        }
        Ok(())
    }

    #[on_game_event]
    fn on_game_event(&mut self, ctx: &Context, ge: &GameEvent) -> ObserverResult {
        let tick = ctx.tick();

        // Breakable props: the break_breakable/broken_breakable/break_prop
        // events are defined in the demo's event list but never networked to
        // GOTV demos; the destruction actually arrives as `entity_killed`
        // (entindex_killed) with the same entindex the break events would
        // have carried. Props are told apart from player deaths by entity
        // class (CDynamicProp / CPhysicsPropMultiplayer / breakables); the
        // position comes from the destroyed entity's body origin at that
        // tick. Assembly dedupes and slices per round.
        if matches!(ge.name(), "break_breakable" | "broken_breakable" | "break_prop" | "entity_killed" | "door_break") {
            let idx = ev_i32(ge, "entindex").or_else(|| ev_i32(ge, "entindex_killed"));
            if let Some(idx) = idx {
                if idx > 0 {
                    if let Ok(e) = ctx.entities().get_by_index(idx as usize) {
                        let class = e.class().name();
                        if class.contains("Prop") || class.contains("Breakable")
                            || class.contains("Window") || class.contains("Door") {
                            let x = world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX");
                            let y = world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY");
                            let z = world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
                            if x != 0.0 || y != 0.0 || z != 0.0 {
                                self.prop_breaks.push((tick, x, y, z));
                            }
                        }
                    }
                }
            }
        }

        // Preserve an explicit connection timeline so the viewer can distinguish
        // a dead player from a disconnected player, including after side changes.
        let event_name = ge.name();
        if matches!(event_name, "player_connect" | "player_connect_full" | "player_disconnect") {
            let uid = ev_i32(ge, "userid");
            let network_id = ev_str(ge, "networkid")
                .or_else(|| ev_str(ge, "network_id"));
            let name = ev_str(ge, "name");
            let steam_id = network_id
                .as_deref()
                .and_then(steam_id_from_network_id)
                .or_else(|| uid.and_then(|id| self.userid_to_steam.get(&id).cloned()))
                .or_else(|| {
                    let name = name.as_deref()?;
                    let mut matches = self.meta.values().filter(|player| player.name.eq_ignore_ascii_case(name));
                    let matched = matches.next()?.steam_id.clone();
                    matches.next().is_none().then_some(matched)
                });
            if let Some(steam_id) = steam_id {
                if let Some(uid) = uid {
                    self.userid_to_steam.insert(uid, steam_id.clone());
                }
                self.connections.push((tick, steam_id, event_name != "player_disconnect"));
            }
        }

        // Feed the userid -> steamId map from events that carry both (player_blind
        // only has userid, so we need this bridge).
        if let (Some(uid), Some(ph)) = (ev_i32(ge, "userid"), ev_i32(ge, "userid_pawn")) {
            if !self.userid_to_steam.contains_key(&uid) {
                if let Some(s) = steam_from_pawn_handle(self, ctx, ph) {
                    self.userid_to_steam.insert(uid, s);
                }
            }
        }

        match ge.name() {
            "round_start" => {
                // Never carry a previous round's clip into a new round. Some GOTV
                // demos omit or delay the first valid clip snapshot; retaining a
                // cached zero then makes a freshly bought rifle appear empty until
                // its first reload. Warmup resets are harmless too.
                // Ignore warmup for match round indexing.
                if !in_warmup(ctx) {
                    self.round_starts.push(tick);
                }
            }
            "round_freeze_end" => {
                // `round_freeze_end` is the authoritative playable-round boundary
                // used to assemble HUD frames. Preserve the full-magazine cache
                // seeded during freeze time: first live snapshots can still carry
                // a stale prior-round clip, and shots/reloads will update it.
                if !in_warmup(ctx) {
                    self.freeze_ends.push(tick);
                    // Team scores and names entering the round (by current side).
                    self.round_scores.insert(tick, team_scores(ctx));
                    self.round_names.insert(tick, team_names(ctx));
                }
            }
            "round_officially_ended" => {
                if in_warmup(ctx) {
                    return Ok(());
                }
                // Winner straight from the game rules (immune to side switches).
                let winner = gamerules_i32(ctx, "m_pGameRules.m_iRoundWinStatus")
                    .and_then(side_of)
                    .map(|s| s.to_string());
                let reason =
                    gamerules_i32(ctx, "m_pGameRules.m_eRoundWinReason").map(|r| r.to_string());
                self.official_ends.push((tick, winner, reason));
            }
            "cs_win_panel_match" => {
                // The deciding round ends the match without round_officially_ended;
                // its winner sits in the game rules status at this moment.
                self.final_winner = gamerules_i32(ctx, "m_pGameRules.m_iRoundWinStatus")
                    .and_then(side_of)
                    .map(|s| s.to_string());
                // Reason for the deciding round end (same code as round_officially_ended).
                self.final_reason =
                    gamerules_i32(ctx, "m_pGameRules.m_eRoundWinReason").map(|r| r.to_string());
                // Final scores and names (with the last round already counted).
                self.final_score = Some(team_scores(ctx));
                self.final_names = Some(team_names(ctx));
            }
            "player_hurt" => {
                let dmg = ev_i32(ge, "dmg_health").unwrap_or(0);
                if dmg <= 0 {
                    return Ok(());
                }
                let atk = ev_i32(ge, "attacker_pawn");
                // No self-damage (attacker == victim).
                if atk.is_none() || atk == ev_i32(ge, "userid_pawn") {
                    return Ok(());
                }
                if let Some(s) = atk.and_then(|h| steam_from_pawn_handle(self, ctx, h)) {
                    let weapon = ev_str(ge, "weapon").unwrap_or_default().to_lowercase();
                    self.hurts.push((tick, s, dmg, weapon));
                }
            }
            "player_death" => {
                let victim = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                let victim = match victim {
                    Some(v) => v,
                    None => return Ok(()),
                };
                let attacker = ev_i32(ge, "attacker_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                let assister = ev_i32(ge, "assister_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                // Victim position: resolve the pawn and read its current position.
                let (mut x, mut y, mut z) = (0.0, 0.0, 0.0);
                if let Some(h) = ev_i32(ge, "userid_pawn") {
                    if let Ok(p) = ctx.entities().get_by_handle(h as u32 as usize) {
                        x = round1(world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
                        y = round1(world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
                        z = round1(world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
                    }
                }
                self.events.push(RawEvent::Kill {
                    tick,
                    attacker,
                    victim,
                    assister,
                    assisted_flash: ev_bool(ge, "assistedflash"),
                    // Raw event code (e.g. "ak47", "knife_butterfly"); the viewer
                    // resolves the kill icon from this code (KILL_FILE).
                    weapon: ev_str(ge, "weapon").unwrap_or_default(),
                    dominated: ev_bool(ge, "dominated"),
                    revenge: ev_bool(ge, "revenge"),
                    attacker_blind: ev_bool(ge, "attackerblind"),
                    no_scope: ev_bool(ge, "noscope"),
                    penetrated: ev_bool(ge, "penetrated"),
                    thru_smoke: ev_bool(ge, "thrusmoke"),
                    headshot: ev_bool(ge, "headshot"),
                    x,
                    y,
                    z,
                });
            }
            name @ ("bomb_planted" | "bomb_defused" | "bomb_exploded") => {
                let kind = match name {
                    "bomb_planted" => BombKind::Planted,
                    "bomb_defused" => BombKind::Defused,
                    _ => BombKind::Exploded,
                };
                // Defuse completed: close the matching defuse interval.
                if matches!(kind, BombKind::Defused) {
                    self.defuse_ends.push((tick, true));
                }
                // The plant window is over once the bomb plants.
                if matches!(kind, BombKind::Planted | BombKind::Defused | BombKind::Exploded) {
                    self.plant_active.clear();
                }
                let player = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                let (mut x, mut y, mut z) = (None, None, None);
                if matches!(kind, BombKind::Planted) {
                    if let Some(h) = ev_i32(ge, "userid_pawn") {
                        if let Ok(p) = ctx.entities().get_by_handle(h as u32 as usize) {
                            x = Some(round1(world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX")));
                            y = Some(round1(world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY")));
                            z = Some(round1(world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ")));
                        }
                    }
                }
                self.events.push(RawEvent::Bomb { tick, kind, player, x, y, z });
            }
            "bomb_begindefuse" => {
                if let Some(uid) = ev_i32(ge, "userid") {
                    self.defuse_begins.push((tick, uid, ev_bool(ge, "haskit")));
                }
            }
            "bomb_abortdefuse" => {
                self.defuse_ends.push((tick, false));
            }
            name @ ("smokegrenade_detonate" | "inferno_startburn" | "hegrenade_detonate"
            | "flashbang_detonate" | "decoy_detonate") => {
                let kind = match name {
                    "smokegrenade_detonate" => GrenadeKind::Smoke,
                    "inferno_startburn" => GrenadeKind::Fire,
                    "hegrenade_detonate" => GrenadeKind::He,
                    "flashbang_detonate" => GrenadeKind::Flash,
                    _ => GrenadeKind::Decoy,
                };
                let id = ev_i32(ge, "entityid").unwrap_or(0);
                self.grenade_dets
                    .push((tick, kind, id, ev_f32(ge, "x"), ev_f32(ge, "y"), ev_f32(ge, "z")));
            }
            "smokegrenade_expired" | "inferno_expire" => {
                let id = ev_i32(ge, "entityid").unwrap_or(0);
                self.grenade_ends.push((id, tick));
            }
            "weapon_fire" => {
                // Tracer only for bullet weapons (the demo has no bullet_impact).
                let w = ev_str(ge, "weapon").unwrap_or_default().to_lowercase();
                let skip = ["knife", "grenade", "flash", "smoke", "molotov", "incgrenade",
                    "inc_", "decoy", "c4", "bomb", "taser", "zeus", "healthshot"];
                if skip.iter().any(|s| w.contains(s)) {
                    if w.contains("knife") {
                        // Knife swing press: resolve the attacker and record
                        // it for the viewmodel's attack animation.
                        let pawn_handle = ev_i32(ge, "userid_pawn");
                        let steam_id = pawn_handle
                            .and_then(|ph| steam_from_pawn_handle(self, ctx, ph))
                            .or_else(|| ev_i32(ge, "userid")
                                .and_then(|uid| self.userid_to_steam.get(&uid).cloned()));
                        if let Some(steam_id) = steam_id {
                            self.knife_fires.push((tick, steam_id));
                        }
                    }
                    self.record_throw(ctx, ge, tick, &w);
                    return Ok(());
                }
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let pawn = pawn_handle.and_then(|ph| {
                    ctx.entities()
                        .get_by_handle(ph as u32 as usize)
                        .ok()
                        .map(|pawn| (ph, pawn))
                });
                // Prefer the pawn identity, but retain fire/ammo events using the
                // controller userid if this tick has no resolvable pawn handle.
                let steam_id = pawn_handle
                    .and_then(|ph| steam_from_pawn_handle(self, ctx, ph))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(steam_id) = steam_id {
                    // The event weapon is authoritative. During switches the pawn's
                    // active handle can briefly lag or resolve to a different label;
                    // keep the shot with handle 0 so assembly resolves it against the
                    // player's active/cached instance of this weapon. This fallback
                    // is shared by every supported firearm, including AWP.
                    let fired_label = weapon_label(&w);
                    if !fired_label.is_empty() {
                        if let Some((_, pawn)) = pawn.as_ref() {
                            let x = round1(world_coord(pawn, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
                            let y = round1(world_coord(pawn, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
                            let z = round1(world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
                            // Eye angles carry BOTH yaw and pitch: the tracer
                            // needs the vertical component too, or every shot
                            // draws flat along the horizon.
                            let (pitch, yaw) = pawn_eye_angles(pawn);
                            self.shots.push((tick, Some(steam_id.clone()), fired_label.clone(), x, y, z, round1(yaw), round1(pitch), w.clone()));
                        }
                        let handle = pawn.as_ref().and_then(|(_, pawn)| {
                            let active_label = active_weapon_label(ctx, pawn);
                            (active_label == fired_label)
                                .then(|| active_weapon_handle(ctx, pawn))
                                .flatten()
                        }).unwrap_or(0);
                        self.weapon_fires.push((tick, steam_id, fired_label, handle));
                    }
                }
            }
            "buytime_ended" => {
                if !in_warmup(ctx) {
                    self.buytime_ends.push(tick);
                }
            }
            // Warmup pickups (deathmatch guns) are skipped so they don't leak into
            // round 1; the bomb and knife are never buys.
            "player_footstep" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|ph| steam_from_pawn_handle(self, ctx, ph))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                let position = pawn_handle
                    .and_then(|ph| ctx.entities().get_by_handle(ph as u32 as usize).ok())
                    .map(|p| pawn_position(p))
                    .or_else(|| {
                        steam_id
                            .as_deref()
                            .and_then(|s| self.position_of_steam(ctx, s))
                    });
                let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                // Mark the real event as the last emission for this player so
                // the synthetic derivation in on_tick_end doesn't double up.
                if let Some(steam) = &steam_id {
                    self.footstep_last_emit.insert(steam.clone(), tick);
                }
                self.footsteps.push((tick, steam_id, x, y, z));
            }
            "item_equip" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                let label = weapon_label(&ev_str(ge, "item").unwrap_or_default());
                if !label.is_empty() {
                    let position = pawn_handle
                        .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                        .map(|p| pawn_position(p))
                        .or_else(|| {
                            steam_id
                                .as_deref()
                                .and_then(|s| self.position_of_steam(ctx, s))
                        });
                    let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                    self.equips.push((tick, steam_id, label, x, y, z));
                }
            }
            "weapon_reload" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                // The event may not carry a weapon; fall back to the pawn's active one.
                let label = weapon_label(&ev_str(ge, "item").unwrap_or_default());
                let label = if label.is_empty() {
                    pawn_handle
                        .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                        .map(|p| active_weapon_label(ctx, p))
                        .unwrap_or_default()
                } else {
                    label
                };
                let position = pawn_handle
                    .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                    .map(|p| pawn_position(p))
                    .or_else(|| {
                        steam_id
                            .as_deref()
                            .and_then(|s| self.position_of_steam(ctx, s))
                    });
                let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                self.reloads.push((tick, steam_id, label, x, y, z));
            }
            "bomb_pickup" | "bomb_dropped" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(steam_id) = steam_id {
                    let position = pawn_handle
                        .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                        .map(|p| pawn_position(p))
                        .or_else(|| self.position_of_steam(ctx, &steam_id));
                    let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                    self.pickups.push((tick, Some(steam_id), "C4".to_string(), x, y, z));
                }
            }
            "item_pickup" if !in_warmup(ctx) => {
                let buyer = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| ev_i32(ge, "userid").and_then(|u| self.userid_to_steam.get(&u).cloned()));
                if let Some(steam) = buyer {
                    let raw = ev_str(ge, "item").unwrap_or_default();
                    let label = weapon_label(&raw);
                    if !label.is_empty() && label != "C4" && label != "Faca" {
                        self.purchases.push((tick, steam.clone(), label.clone()));
                        // A handling sound for pickups that are not covered by an
                        // immediately following item_equip (ground/bought alike;
                        // the viewer suppresses duplicates against equips).
                        let position = ev_i32(ge, "userid_pawn")
                            .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                            .map(|p| pawn_position(&p))
                            .or_else(|| self.position_of_steam(ctx, &steam));
                        let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                        self.pickups.push((tick, Some(steam), label, x, y, z));
                    }
                }
            }
            "player_blind" => {
                let dur = ev_f32(ge, "blind_duration");
                if dur > 0.0 {
                    if let Some(uid) = ev_i32(ge, "userid") {
                        // Flasher: player_blind carries the thrower as `attacker` (a
                        // userid, not a pawn handle, unlike player_hurt), resolved
                        // via the same userid -> steam bridge as the victim.
                        let flasher = ev_i32(ge, "attacker")
                            .and_then(|u| self.userid_to_steam.get(&u).cloned());
                        self.blinds_raw.push((tick, uid, dur, flasher));
                    }
                }
            }
            "bullet_damage" => {
                let attacker = ev_i32(ge, "attacker_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                let victim = ev_i32(ge, "victim_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h));
                if victim.is_some() || attacker.is_some() {
                    self.bullet_damages.push((
                        tick,
                        attacker,
                        victim,
                        round1(ev_f32(ge, "distance") as f64),
                        round1(ev_f32(ge, "damage_dir_x") as f64),
                        round1(ev_f32(ge, "damage_dir_y") as f64),
                        round1(ev_f32(ge, "damage_dir_z") as f64),
                        ev_bool(ge, "no_scope"),
                        ev_bool(ge, "in_air"),
                        ev_i32(ge, "num_penetrations").unwrap_or(0),
                    ));
                }
            }
            "weapon_zoom" | "weapon_zoom_rifle" => {
                let steam_id = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(s) = steam_id {
                    self.zooms.push((tick, Some(s)));
                }
            }
            "bomb_beginplant" | "bomb_abortplant" => {
                let steam_id = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(self, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| self.userid_to_steam.get(&uid).cloned())
                    });
                // The C4 draw happens WITH the plant animation; the active-
                // weapon debounce would eat the exact-tick C4 label and push
                // it ~3 samples late, so the plant window marks the switch as
                // trusted (see the frame weapon-debounce bypass).
                if let Some(steam) = &steam_id {
                    if event_name == "bomb_beginplant" {
                        self.plant_active.insert(steam.clone(), tick);
                    } else {
                        self.plant_active.remove(steam);
                    }
                }
                self.plants.push((
                    tick,
                    steam_id,
                    ev_i32(ge, "site").unwrap_or(0) as u8,
                    event_name == "bomb_abortplant",
                ));
            }
            // buytime_ended is handled by its own arm above (line ~920).
            "cs_round_start_beep" | "cs_round_final_beep" | "round_time_warning" => {
                let kind = match event_name {
                    "cs_round_start_beep" => 0u8,
                    "cs_round_final_beep" => 1,
                    _ => 3,
                };
                self.round_notices.push((tick, kind));
            }
            // Everything else in the demo (player_spawn/team changes,
            // other_death = chickens, connect_full, hltv_versioninfo, announce
            // phases) is either derivable from already-collected state or
            // cosmetic; see Docs/PROJECT_FILE_GUIDE.txt.
            _ => {}
        }
        Ok(())
    }
}

impl Collector {
    /// A grenade's weapon_fire is its release: note who threw what; the thrower's
    /// position, eye angles and stance are read at the end of the tick (on_tick_end),
    /// to offer the throw as a `setpos ...;setang ...` line.
    fn record_throw(&mut self, ctx: &Context, ge: &GameEvent, tick: u32, weapon: &str) {
        let kind = if weapon.contains("smoke") {
            GrenadeKind::Smoke
        } else if weapon.contains("flash") {
            GrenadeKind::Flash
        } else if weapon.contains("molotov") || weapon.contains("incgrenade") || weapon.contains("inc_") {
            GrenadeKind::Fire
        } else if weapon.contains("hegrenade") {
            GrenadeKind::He
        } else if weapon.contains("decoy") {
            GrenadeKind::Decoy
        } else {
            return; // knife, C4, zeus...
        };
        let Some(ph) = ev_i32(ge, "userid_pawn") else { return };
        let Ok(p) = ctx.entities().get_by_handle(ph as u32 as usize) else { return };
        let Some(steam_id) = self.pawn_to_steam.get(&p.index()).cloned() else { return };
        self.pending_throws.push((tick, ph as u32, steam_id, kind));
    }
}

/// How many demo ticks between parse-progress callbacks (throttle). At 64 tps a
/// 30-min demo is ~115k ticks, so this yields a couple hundred smooth updates.
const PROGRESS_TICK_INTERVAL: u32 = 512;
/// Animation-state sampling stride in demo ticks (~0.5 s at 64 tps).
const ANIM_STRIDE: u32 = 32;

/// Synthetic footstep derivation (demos rarely emit player_footstep for
/// running): CS2 demos run at 64 tps; run speed is 250 u/s so a full-speed
/// step lands every ~85u ≈ 0.34 s (matching the 22-tick quiet interval).
/// Speed threshold ~135 u/s separates running from the silent walk/crouch
/// gaits; ≥500u in one tick is a respawn/teleport, never a step.
const TICK_RATE_HZ: f64 = 64.0;
const FOOTSTEP_DIST: f64 = 85.0;
const FOOTSTEP_RUN_SPEED: f64 = 135.0;
const FOOTSTEP_MIN_TICKS: u32 = 22;
const FOOTSTEP_TELEPORT: f64 = 500.0;
/// The C4 plant motion lasts ~3.2 s; the C4 label bypasses the active-weapon
/// debounce while a plant is in progress (64 tps).
const PLANT_WINDOW_TICKS: u32 = 3 * 64 + 32;

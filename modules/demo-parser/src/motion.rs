//! Per-tick player motion and full-frame sampling.
//!
//! Sampling runs in `on_tick_end`, not `on_tick_start`: tick N's motion then
//! matches tick N's post-shot state (eye angles, view/aim punch) instead of
//! lagging one tick (15.6 ms at 64 Hz) behind `weapon_fire` events.
//! No `SvcUserCmds` walk happens on normal loads: usercmds are sparse
//! keyframes (absent on kill ticks), so they cannot replace this stream.

use crate::collector::{steam_from_pawn_handle, Collector, RawFrame, RawMotionFrame, RawThrow, C4Sample, WEAPON_DEBOUNCE_SAMPLES, PLANT_WINDOW_TICKS, PROGRESS_TICK_INTERVAL};
use crate::aim::{pawn_eye_angles, pawn_view_punch, pawn_aim_punch, round3};
use crate::props::*;
use crate::schema::{PlayerMeta, PlayerMotion, PlayerState};
use crate::weapons::*;
use source2_demo::prelude::*;

/// Steady-state tick hook: controller/win-status/pause tracking, then motion
/// capture. Called from the dispatcher in `collector.rs` at tick end.
pub(crate) fn on_tick_end_sample(c: &mut Collector, ctx: &Context) -> ObserverResult {
    let tick = ctx.tick();

        // Emit throttled parse progress (stage 0) so the UI can show a real bar.
        if c.total_ticks > 0
            && tick.wrapping_sub(c.last_progress_tick) >= PROGRESS_TICK_INTERVAL
        {
            c.last_progress_tick = tick;
            let total = c.total_ticks;
            if let Some(cb) = c.progress.as_mut() {
                cb(0, tick.min(total), total);
            }
        }

        // Controller indices remain stable while connected. Refresh their list once
        // per second, but resolve pawn handles every tick because pawns can respawn.
        if c.controller_indices.is_empty()
            || tick.wrapping_sub(c.last_controller_scan) >= 64
        {
            c.controller_indices.clear();
            for ctrl in ctx.entities().iter() {
                if ctrl.class().name() == "CCSPlayerController" {
                    c.controller_indices.push(ctrl.index() as usize);
                }
            }
            c.last_controller_scan = tick;
        }
        c.pawn_to_steam.clear();
        for &index in &c.controller_indices {
            let Ok(ctrl) = ctx.entities().get_by_index(index) else { continue; };
            let handle = prop_u32(ctrl, "m_hPlayerPawn");
            if let Ok(pawn) = ctx.entities().get_by_handle(handle as usize) {
                let steam = prop_u64(ctrl, "m_steamID");
                if steam != 0 {
                    c.pawn_to_steam.insert(pawn.index(), steam.to_string());
                    // FL_ONGROUND (bit 0 of m_fFlags): remember the feet height, so a
                    // jumpthrow's setpos can use the takeoff point.
                    if prop_i32(pawn, "m_fFlags") & 1 != 0 {
                        let z = world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ");
                        c.last_ground_z.insert(steam.to_string(), z);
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
        if win_status != 0 && c.prev_win_status == 0 && !in_warmup(ctx) {
            let winner = side_of(win_status).map(|s| s.to_string());
            let reason =
                gamerules_i32(ctx, "m_pGameRules.m_eRoundWinReason").map(|r| r.to_string());
            c.synth_ends.push((tick, winner, reason));
        }
        c.prev_win_status = win_status;

        // Pause/timeout tracking (every tick). The game rules expose tactical
        // timeouts (per side) and an admin/tech pause (match waiting for resume);
        // we record [start, end] intervals, opening one on the live -> paused edge
        // and closing it on the paused -> live edge.
        match (pause_state(ctx), c.pause_open.is_some()) {
            (Some((kind, side)), false) => {
                c.pause_open = Some((tick, kind.to_string(), side));
            }
            (None, true) => {
                let (start, kind, side) = c.pause_open.take().unwrap();
                c.pauses.push((start, tick, kind, side));
            }
            _ => {}
        }


        // Capture compact transforms each tick, but retain inventory/health/etc.
        // only at the lower full-state rate. This keeps raw motion responsive
        // without serializing the entire player state every demo tick.
        let capture_full = c.last_cap == 0 || tick.wrapping_sub(c.last_cap) >= c.tick_step;
        if capture_full { c.last_cap = tick; }
        let mut motion_players = Vec::with_capacity(10);
        let mut players = if capture_full { Vec::with_capacity(10) } else { Vec::new() };
        let controller_indices = c.controller_indices.clone();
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
            // compact and old parses backward-compatible. The punch decays
            // by age: the recorded angle is frozen between shots, so the
            // controller's m_nTickBase clocks it (128 Hz vpTick clock; see
            // aim::pawn_view_punch). prop_i32 returns 0 when the field is
            // missing (older schemas) -> pawn_view_punch keeps the raw angle.
            let view_punch = pawn_view_punch(pawn, match prop_i32(ctrl, "m_nTickBase") { v if v > 0 => Some(v as u32), _ => None });
            let aim_punch = pawn_aim_punch(pawn);
            let air = match pawn.get_property("m_fFlags") {
                Ok(FieldValue::Unsigned32(f)) => ((f & 1) == 0).then_some(true),
                Ok(FieldValue::Signed32(f)) => ((f & 1) == 0).then_some(true),
                _ => None,
            };
            motion_players.push(PlayerMotion { steam_id: steam_id.clone(), x, y, z, yaw: round3(yaw), pitch: round3(pitch), alive: prop_i32(pawn, "m_lifeState") == 0, duck, scoped, view_punch, aim_punch, air });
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
            if !c.meta.contains_key(&steam_id) {
                let name = ev_name(ctrl);
                c.meta_order.push(steam_id.clone());
                c.meta.insert(
                    steam_id.clone(),
                    PlayerMeta { steam_id: steam_id.clone(), name, start_side: side.into(), comp_color, crosshair_code, viewmodel_fov, viewmodel_offset },
                );
            } else if let Some(m) = c.meta.get_mut(&steam_id) {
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
            let plant_window = c.plant_active.get(&steam_id).is_some_and(|t| {
                tick.saturating_sub(*t) < PLANT_WINDOW_TICKS
            });
            let weapon = {
                let entry = c.weapon_debounce.entry(steam_id.clone()).or_insert((raw_weapon.clone(), 0));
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
                yaw: round3(yaw),
                pitch: round3(pitch),
                duck,
                scoped,
                view_punch,
                aim_punch,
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
        c.motion_frames.push(RawMotionFrame { tick, players: motion_players });
        if !capture_full { return Ok(()); }
        c.frames.push(RawFrame { tick, players });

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
                let prev = c.inspect_pending.insert(e.index(), *pending);
                if *pending && prev != Some(true) {
                    let owner = prop_u32(e, "m_hOwnerEntity");
                    let steam = ctx
                        .entities()
                        .get_by_handle(owner as usize)
                        .ok()
                        .and_then(|p| c.pawn_to_steam.get(&p.index()).cloned());
                    if steam.is_some() {
                        c.inspects.push((tick, steam));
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
                let thrower = steam_from_pawn_handle(c, ctx, prop_u32(e, "m_hThrower") as i32);
                c.proj_points
                    .push((e.index(), tick, kind, round1(x), round1(y), round1(z), thrower));
            }
            // C4 state: planted/gone keyframes are recorded from events; this samples
            // the carried or dropped entity while it remains a CC4.
            if cls == "CC4" && !c4_seen {
                c4_seen = true;
                let owner = prop_u32(e, "m_hOwnerEntity");
                let sample = match ctx.entities().get_by_handle(owner as usize) {
                    Ok(o) => match c.pawn_to_steam.get(&o.index()) {
                        Some(s) => Some(C4Sample::Carried(s.clone())),
                        None => None,
                    },
                    Err(_) => Some(C4Sample::Ground(
                        round1(world_coord(e, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX")),
                        round1(world_coord(e, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY")),
                        round1(world_coord(e, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ")),
                    )),
                };
                if let Some(sample) = sample { c.c4_samples.push((tick, sample)); }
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
                    if c.planted_c4_last != Some(sample) {
                        c.planted_c4_last = Some(sample);
                        // Bombsite letter source: m_nBombSite (0 = A, 1 = B).
                        let site = match prop_i32(e, "m_nBombSite") {
                            0 => Some(0u8),
                            1 => Some(1u8),
                            _ => None,
                        };
                        c.planted_c4_samples.push((tick, sample.0, sample.1, sample.2, site));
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
                Ok(o) => !c.pawn_to_steam.contains_key(&o.index()),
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
            c.ground_samples.push((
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

/// Flush this tick's pending grenade throws and shots at tick end: the pawn
/// state read during the `weapon_fire` event is still the previous tick's,
/// so eye angles are captured here, exactly like throws already were.
pub(crate) fn flush_pending(c: &mut Collector, ctx: &Context) {
        for (tick, handle, steam_id, kind) in std::mem::take(&mut c.pending_throws) {
            let Ok(p) = ctx.entities().get_by_handle(handle as usize) else { continue };
            let (pitch, yaw) = pawn_eye_angles(p);
            c.throws.push(RawThrow {
                tick,
                kind,
                x: world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"),
                y: world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"),
                z: world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"),
                pitch,
                yaw,
                crouched: prop_bool(p, "m_pMovementServices.m_bDucked"),
                airborne: prop_i32(p, "m_fFlags") & 1 == 0,
                ground_z: c.last_ground_z.get(&steam_id).copied(),
                steam_id,
            });
        }


    for (tick, handle, steam_id, weapon, item) in std::mem::take(&mut c.pending_shots) {
        let Ok(p) = ctx.entities().get_by_handle(handle as usize) else { continue };
        let (pitch, yaw) = pawn_eye_angles(p);
        let x = round1(world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
        let y = round1(world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
        let z = round1(world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
        // Replace the event-time placeholder (same tick + steam), if present.
        if let Some(slot) = c.shots.iter_mut().rev().find(|s| s.0 == tick && s.1.as_deref() == Some(steam_id.as_str())) {
            slot.3 = x; slot.4 = y; slot.5 = z;
            slot.6 = round3(yaw); slot.7 = round3(pitch);
        } else {
            c.shots.push((tick, Some(steam_id), weapon, x, y, z, round3(yaw), round3(pitch), item));
        }
    }
}

//! Game-event handlers (`weapon_fire`, `player_death`, grenades, blinds,
//! bomb, round phases, sound events). Extracted from the old monolithic
//! collector; each arm records raw data only, assembly stays in `assemble.rs`.

use crate::aim::{pawn_eye_angles, round3};
use crate::collector::{steam_from_pawn_handle, steam_id_from_network_id, pawn_position, BombKind, Collector, GrenadeKind, RawEvent};
use crate::props::*;
use crate::weapons::*;
use source2_demo::prelude::*;

pub(crate) fn on_game_event(c: &mut Collector, ctx: &Context, ge: &GameEvent) -> ObserverResult {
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
                                c.prop_breaks.push((tick, x, y, z));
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
                .or_else(|| uid.and_then(|id| c.userid_to_steam.get(&id).cloned()))
                .or_else(|| {
                    let name = name.as_deref()?;
                    let mut matches = c.meta.values().filter(|player| player.name.eq_ignore_ascii_case(name));
                    let matched = matches.next()?.steam_id.clone();
                    matches.next().is_none().then_some(matched)
                });
            if let Some(steam_id) = steam_id {
                if let Some(uid) = uid {
                    c.userid_to_steam.insert(uid, steam_id.clone());
                }
                c.connections.push((tick, steam_id, event_name != "player_disconnect"));
            }
        }

        // Feed the userid -> steamId map from events that carry both (player_blind
        // only has userid, so we need this bridge).
        if let (Some(uid), Some(ph)) = (ev_i32(ge, "userid"), ev_i32(ge, "userid_pawn")) {
            if !c.userid_to_steam.contains_key(&uid) {
                if let Some(s) = steam_from_pawn_handle(c, ctx, ph) {
                    c.userid_to_steam.insert(uid, s);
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
                    c.round_starts.push(tick);
                }
            }
            "round_freeze_end" => {
                // `round_freeze_end` is the authoritative playable-round boundary
                // used to assemble HUD frames. Preserve the full-magazine cache
                // seeded during freeze time: first live snapshots can still carry
                // a stale prior-round clip, and shots/reloads will update it.
                if !in_warmup(ctx) {
                    c.freeze_ends.push(tick);
                    // Team scores and names entering the round (by current side).
                    c.round_scores.insert(tick, team_scores(ctx));
                    c.round_names.insert(tick, team_names(ctx));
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
                c.official_ends.push((tick, winner, reason));
            }
            "cs_win_panel_match" => {
                // The deciding round ends the match without round_officially_ended;
                // its winner sits in the game rules status at this moment.
                c.final_winner = gamerules_i32(ctx, "m_pGameRules.m_iRoundWinStatus")
                    .and_then(side_of)
                    .map(|s| s.to_string());
                // Reason for the deciding round end (same code as round_officially_ended).
                c.final_reason =
                    gamerules_i32(ctx, "m_pGameRules.m_eRoundWinReason").map(|r| r.to_string());
                // Final scores and names (with the last round already counted).
                c.final_score = Some(team_scores(ctx));
                c.final_names = Some(team_names(ctx));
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
                if let Some(s) = atk.and_then(|h| steam_from_pawn_handle(c, ctx, h)) {
                    let weapon = ev_str(ge, "weapon").unwrap_or_default().to_lowercase();
                    c.hurts.push((tick, s, dmg, weapon));
                }
            }
            "player_death" => {
                let victim = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
                let victim = match victim {
                    Some(v) => v,
                    None => return Ok(()),
                };
                let attacker = ev_i32(ge, "attacker_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
                let assister = ev_i32(ge, "assister_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
                // Victim position: resolve the pawn and read its current position.
                let (mut x, mut y, mut z) = (0.0, 0.0, 0.0);
                if let Some(h) = ev_i32(ge, "userid_pawn") {
                    if let Ok(p) = ctx.entities().get_by_handle(h as u32 as usize) {
                        x = round1(world_coord(p, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
                        y = round1(world_coord(p, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
                        z = round1(world_coord(p, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
                    }
                }
                c.events.push(RawEvent::Kill {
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
                    c.defuse_ends.push((tick, true));
                }
                // The plant window is over once the bomb plants.
                if matches!(kind, BombKind::Planted | BombKind::Defused | BombKind::Exploded) {
                    c.plant_active.clear();
                }
                let player = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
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
                c.events.push(RawEvent::Bomb { tick, kind, player, x, y, z });
            }
            "bomb_begindefuse" => {
                if let Some(uid) = ev_i32(ge, "userid") {
                    c.defuse_begins.push((tick, uid, ev_bool(ge, "haskit")));
                }
            }
            "bomb_abortdefuse" => {
                c.defuse_ends.push((tick, false));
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
                c.grenade_dets
                    .push((tick, kind, id, ev_f32(ge, "x"), ev_f32(ge, "y"), ev_f32(ge, "z")));
            }
            "smokegrenade_expired" | "inferno_expire" => {
                let id = ev_i32(ge, "entityid").unwrap_or(0);
                c.grenade_ends.push((id, tick));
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
                            .and_then(|ph| steam_from_pawn_handle(c, ctx, ph))
                            .or_else(|| ev_i32(ge, "userid")
                                .and_then(|uid| c.userid_to_steam.get(&uid).cloned()));
                        if let Some(steam_id) = steam_id {
                            c.knife_fires.push((tick, steam_id));
                        }
                    }
                    c.record_throw(ctx, ge, tick, &w);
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
                    .and_then(|ph| steam_from_pawn_handle(c, ctx, ph))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(steam_id) = steam_id {
                    // The event weapon is authoritative. During switches the pawn's
                    // active handle can briefly lag or resolve to a different label;
                    // keep the shot with handle 0 so assembly resolves it against the
                    // player's active/cached instance of this weapon. This fallback
                    // is shared by every supported firearm, including AWP.
                    let fired_label = weapon_label(&w);
                    if !fired_label.is_empty() {
                        if let Some((ph, pawn)) = pawn.as_ref() {
                            let x = round1(world_coord(pawn, "CBodyComponent.m_cellX", "CBodyComponent.m_vecX"));
                            let y = round1(world_coord(pawn, "CBodyComponent.m_cellY", "CBodyComponent.m_vecY"));
                            let z = round1(world_coord(pawn, "CBodyComponent.m_cellZ", "CBodyComponent.m_vecZ"));
                            // Eye angles carry BOTH yaw and pitch: the tracer
                            // needs the vertical component too, or every shot
                            // draws flat along the horizon. The values read
                            // here are still the previous tick's, so queue the
                            // shot and refresh yaw/pitch (and position) at
                            // tick end (`motion::flush_pending`), sharing tick
                            // N's exact motion state. A placeholder entry is
                            // pushed now so ordering/count stay stable even if
                            // the pawn vanishes before tick end.
                            let (pitch, yaw) = pawn_eye_angles(pawn);
                            c.pending_shots.push((tick, *ph as u32, steam_id.clone(), fired_label.clone(), w.clone()));
                            c.shots.push((tick, Some(steam_id.clone()), fired_label.clone(), x, y, z, round3(yaw), round3(pitch), w.clone()));
                        }
                        let handle = pawn.as_ref().and_then(|(_, pawn)| {
                            let active_label = active_weapon_label(ctx, pawn);
                            (active_label == fired_label)
                                .then(|| active_weapon_handle(ctx, pawn))
                                .flatten()
                        }).unwrap_or(0);
                        c.weapon_fires.push((tick, steam_id, fired_label, handle));
                    }
                }
            }
            "buytime_ended" => {
                if !in_warmup(ctx) {
                    c.buytime_ends.push(tick);
                }
            }
            // Warmup pickups (deathmatch guns) are skipped so they don't leak into
            // round 1; the bomb and knife are never buys.
            "player_footstep" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|ph| steam_from_pawn_handle(c, ctx, ph))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                let position = pawn_handle
                    .and_then(|ph| ctx.entities().get_by_handle(ph as u32 as usize).ok())
                    .map(|p| pawn_position(p))
                    .or_else(|| {
                        steam_id
                            .as_deref()
                            .and_then(|s| c.position_of_steam(ctx, s))
                    });
                let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                // Mark the real event as the last emission for this player so
                // the synthetic derivation in on_tick_end doesn't double up.
                if let Some(steam) = &steam_id {
                    c.footstep_last_emit.insert(steam.clone(), tick);
                }
                c.footsteps.push((tick, steam_id, x, y, z));
            }
            "item_equip" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                let label = weapon_label(&ev_str(ge, "item").unwrap_or_default());
                if !label.is_empty() {
                    let position = pawn_handle
                        .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                        .map(|p| pawn_position(p))
                        .or_else(|| {
                            steam_id
                                .as_deref()
                                .and_then(|s| c.position_of_steam(ctx, s))
                        });
                    let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                    c.equips.push((tick, steam_id, label, x, y, z));
                }
            }
            "weapon_reload" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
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
                            .and_then(|s| c.position_of_steam(ctx, s))
                    });
                let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                c.reloads.push((tick, steam_id, label, x, y, z));
            }
            "bomb_pickup" | "bomb_dropped" => {
                let pawn_handle = ev_i32(ge, "userid_pawn");
                let steam_id = pawn_handle
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(steam_id) = steam_id {
                    let position = pawn_handle
                        .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                        .map(|p| pawn_position(p))
                        .or_else(|| c.position_of_steam(ctx, &steam_id));
                    let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                    c.pickups.push((tick, Some(steam_id), "C4".to_string(), x, y, z));
                }
            }
            "item_pickup" if !in_warmup(ctx) => {
                let buyer = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| ev_i32(ge, "userid").and_then(|u| c.userid_to_steam.get(&u).cloned()));
                if let Some(steam) = buyer {
                    let raw = ev_str(ge, "item").unwrap_or_default();
                    let label = weapon_label(&raw);
                    if !label.is_empty() && label != "C4" && label != "Faca" {
                        c.purchases.push((tick, steam.clone(), label.clone()));
                        // A handling sound for pickups that are not covered by an
                        // immediately following item_equip (ground/bought alike;
                        // the viewer suppresses duplicates against equips).
                        let position = ev_i32(ge, "userid_pawn")
                            .and_then(|h| ctx.entities().get_by_handle(h as u32 as usize).ok())
                            .map(|p| pawn_position(&p))
                            .or_else(|| c.position_of_steam(ctx, &steam));
                        let (x, y, z) = position.unwrap_or((0.0, 0.0, 0.0));
                        c.pickups.push((tick, Some(steam), label, x, y, z));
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
                            .and_then(|u| c.userid_to_steam.get(&u).cloned());
                        c.blinds_raw.push((tick, uid, dur, flasher));
                    }
                }
            }
            "bullet_damage" => {
                let attacker = ev_i32(ge, "attacker_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
                let victim = ev_i32(ge, "victim_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h));
                if victim.is_some() || attacker.is_some() {
                    c.bullet_damages.push((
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
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                if let Some(s) = steam_id {
                    c.zooms.push((tick, Some(s)));
                }
            }
            "bomb_beginplant" | "bomb_abortplant" => {
                let steam_id = ev_i32(ge, "userid_pawn")
                    .and_then(|h| steam_from_pawn_handle(c, ctx, h))
                    .or_else(|| {
                        ev_i32(ge, "userid")
                            .and_then(|uid| c.userid_to_steam.get(&uid).cloned())
                    });
                // The C4 draw happens WITH the plant animation; the active-
                // weapon debounce would eat the exact-tick C4 label and push
                // it ~3 samples late, so the plant window marks the switch as
                // trusted (see the frame weapon-debounce bypass).
                if let Some(steam) = &steam_id {
                    if event_name == "bomb_beginplant" {
                        c.plant_active.insert(steam.clone(), tick);
                    } else {
                        c.plant_active.remove(steam);
                    }
                }
                c.plants.push((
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
                c.round_notices.push((tick, kind));
            }
            // Everything else in the demo (player_spawn/team changes,
            // other_death = chickens, connect_full, hltv_versioninfo, announce
            // phases) is either derivable from already-collected state or
            // cosmetic; see Docs/PROJECT_FILE_GUIDE.txt.
            _ => {}
        }
    Ok(())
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

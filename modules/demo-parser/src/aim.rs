//! Aim readers: eye angles, view punch, aim punch (all degrees, 0.001° precision).
//!
//! Encoding measured on GOTV demos: resting punch axes are exact 0.0, while
//! non-zero axes carry the same 180° offset as `m_angEyeAngles`
//! (179.01° = -0.99°). The `c.abs() < 1e-4` zero-guard must run before the
//! -180 wrap, or an exact 0.0 resting axis wraps to -180°.

use source2_demo::prelude::*;

/// Round to 0.001 (degrees for angles, seconds where used for times at 4dp use `round4` in assemble).
pub(crate) fn round3(n: f64) -> f64 {
    (n * 1000.0).round() / 1000.0
}

fn wrap180(v: f64) -> f64 {
    let v = (v - 180.0).rem_euclid(360.0);
    if v > 180.0 { v - 360.0 } else { v }
}

fn vec3(e: &Entity, path: &str) -> Option<[f64; 3]> {
    match e.get_property(path) {
        Ok(FieldValue::Vector3D(a)) => Some([a[0] as f64, a[1] as f64, a[2] as f64]),
        _ => None,
    }
}

/// Decode raw `m_angEyeAngles` (x=pitch, y=yaw) to degrees as the game's
/// `setang` takes them: (pitch, yaw), pitch up negative.
///
/// The recorded values carry a 180° offset (179.965° = -0.035°). Pitch needs
/// the same zero-guard as the punch readers: a raw pitch of exactly 0.0 is
/// a level view, but wrap180 would turn it into 180° (straight down). Some
/// demos carry that raw 0.0 for long stretches (mir.dem round 1, t=64.4-65.9),
/// which clamped the POV camera to the floor. Yaw keeps plain wrap180: yaw 0
/// is a real direction, and raw 0.0 yaw only occurs on uninitialised pawns.
fn decode_eye_angles(a: [f64; 3]) -> (f64, f64) {
    let pitch = if a[0].abs() < 1e-4 { 0.0 } else { wrap180(a[0]) };
    (round3(pitch), round3(wrap180(a[1])))
}

pub(crate) fn pawn_eye_angles(e: &Entity) -> (f64, f64) {
    match vec3(e, "m_angEyeAngles") {
        Some(a) => decode_eye_angles(a),
        _ => (0.0, 0.0),
    }
}

/// Camera punch from `m_pCameraServices.m_vecCsViewPunchAngle`, decayed to 0
/// by punch age. The reason for decay: measured on `mir.dem`, the recorded
/// punch fields stay bit-identical between shots (they never decay in the
/// demo), so a shot's recoil angle would otherwise persist unchanged until
/// the next shot (76 ticks / 1.19 s on the Kiryu kill). Decay parameters
/// measured in the same audit (`/tmp/vp-clock` from the Deagle kill at demo
/// tick 83930 and the AK burst at 15083..15108):
///
/// * the vpTick clock (`m_nCsViewPunchAngleTick` + `...TickRatio` fraction)
///   runs at 128 Hz = 2 ticks per demo tick: shot-to-shot `vpTick` deltas
///   were 154 over 76 demo ticks (Deagle) and 12/14 over 6/7 demo ticks (AK);
/// * the controller clock `m_nTickBase` (CCSPlayerController) runs at 64 Hz,
///   one per demo tick, and `2 * ctrlTickBase - vpFrac ~= 1.63` at fresh
///   shots (the sub-tick shot instant, ~12 ms - the within-tick fraction of
///   "now" is not recorded, so this offset is the age error bound);
/// * the recorded `predictableBaseAngleVel` equals `-18.18 * decoded VP` on
///   every fresh shot (both components, both weapons) - the game's punch
///   recovery converges at that rate, hence `exp(-18.18 * age_s)`.
///
/// `ctrl_tick_base` is the player's controller `m_nTickBase` read by
/// `motion.rs` (the pawn has no such field; `m_flSimulationTime` is missing
/// on pawns and constant on controllers, so neither can clock the punch).
/// Fallback: when the tick base or punch timing is missing, the decoded
/// punch is returned undecayed (pre-decay behavior).
/// None when absent, at rest, or every decayed axis below 0.01 deg.
pub(crate) fn pawn_view_punch(e: &Entity, ctrl_tick_base: Option<u32>) -> Option<[f64; 3]> {
    let a = vec3(e, "m_pCameraServices.m_vecCsViewPunchAngle")?;
    let mut out = [0.0f64; 3];
    for (i, &c) in a.iter().enumerate() {
        out[i] = if c.abs() < 1e-4 { 0.0 } else { round3(wrap180(c)) };
    }
    if !out.iter().any(|c| c.abs() >= 0.001) {
        return None;
    }
    if let Some(age_s) = view_punch_age_s(e, ctrl_tick_base) {
        let scale = (-18.18 * age_s).exp();
        for c in out.iter_mut() {
            *c = round3(*c * scale);
        }
        if out.iter().all(|c| c.abs() < 0.01) {
            return None;
        }
    }
    Some(out)
}

/// Punch age in seconds: `((2 * ctrl_tick_base - vpFrac) / 128).max(0)`.
/// None when either clock is missing (caller keeps the undecayed punch).
fn view_punch_age_s(e: &Entity, ctrl_tick_base: Option<u32>) -> Option<f64> {
    let tick_base = ctrl_tick_base?;
    let (vp_tick, vp_ratio) = pawn_view_punch_timing(e);
    let vp_frac = vp_tick? as f64 + vp_ratio?;
    Some((((2.0 * tick_base as f64) - vp_frac) / 128.0).max(0.0))
}

/// View-punch tick/ratio (diagnostics/future interp): (tick, ratio).
#[allow(dead_code)]
pub(crate) fn pawn_view_punch_timing(e: &Entity) -> (Option<u32>, Option<f64>) {
    let tick = match e.get_property("m_pCameraServices.m_nCsViewPunchAngleTick") {
        Ok(FieldValue::Signed32(v)) => Some(*v as u32),
        Ok(FieldValue::Unsigned32(v)) => Some(*v),
        _ => None,
    };
    let ratio = match e.get_property("m_pCameraServices.m_flCsViewPunchAngleTickRatio") {
        Ok(FieldValue::Float(v)) => Some(*v as f64),
        _ => None,
    };
    (tick, ratio)
}

/// Aim punch from `m_pAimPunchServices.m_predictableBaseAngle` (degrees,
/// pitch/yaw/roll as recorded; unlike view/eye punch these come small and
/// centred on 0 in audit dumps, e.g. (-0.62, 0.00, 0) after a shot vs
/// (0,0,0) at rest — no 180° offset, so no wrap; only the 1e-4 zero-guard
/// and 0.001° rounding apply). Velocity/interp are exposed separately for
/// future extrapolation; the stored per-tick value is the base angle.
///
/// Returns None when the prop is absent or every axis rounds below 0.001°.
pub(crate) fn pawn_aim_punch(e: &Entity) -> Option<[f64; 3]> {
    let a = vec3(e, "m_pAimPunchServices.m_predictableBaseAngle")?;
    let mut out = [0.0f64; 3];
    for (i, &c) in a.iter().enumerate() {
        out[i] = if c.abs() < 1e-4 { 0.0 } else { round3(c) };
    }
    if out.iter().any(|c| c.abs() >= 0.001) { Some(out) } else { None }
}

/// Aim-punch timing/velocity: (base_tick, interp_amount, base_angle_vel).
#[allow(dead_code)]
pub(crate) fn pawn_aim_punch_timing(e: &Entity) -> (Option<u32>, Option<f64>, Option<[f64; 3]>) {
    let tick = match e.get_property("m_pAimPunchServices.m_predictableBaseTick") {
        Ok(FieldValue::Signed32(v)) => Some(*v as u32),
        Ok(FieldValue::Unsigned32(v)) => Some(*v),
        _ => None,
    };
    let interp = match e.get_property("m_pAimPunchServices.m_predictableBaseTickInterpAmount") {
        Ok(FieldValue::Float(v)) => Some(*v as f64),
        _ => None,
    };
    let vel = vec3(e, "m_pAimPunchServices.m_predictableBaseAngleVel").map(|v| {
        [round3(v[0]), round3(v[1]), round3(v[2])]
    });
    (tick, interp, vel)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn eye_pitch_zero_does_not_wrap_to_180() {
        // Raw pitch 0.0 is a level view, not 180° (straight down).
        assert_eq!(decode_eye_angles([0.0, 217.5, 0.0]), (0.0, 37.5));
        // Normal 180°-offset pitch still decodes: 180.035 -> 0.035, 179.965 -> -0.035.
        assert_eq!(decode_eye_angles([180.035, 217.5, 0.0]), (0.035, 37.5));
        assert_eq!(decode_eye_angles([179.965, 217.5, 0.0]), (-0.035, 37.5));
        // Pitch up is negative, pitch down positive.
        assert_eq!(decode_eye_angles([190.0, 180.0, 0.0]), (10.0, 0.0));
        // Yaw still wraps: raw 270 -> 90.
        assert_eq!(decode_eye_angles([180.0, 270.0, 0.0]), (0.0, 90.0));
    }

    #[test]
    fn round3_precision() {
        assert_eq!(round3(178.7753601 % 360.0), 178.775);
        assert_eq!(round3(-1.2246399), -1.225);
        assert_eq!(wrap180(0.0), 180.0); // why the zero-guard must run first: 0.0 would wrap to +/-180
    }

    /// Decay math on the measured vpTick clock (128 Hz): at the mirrored
    /// demo's Deagle kill shot (demo tick 83930), `vpFrac = 175196.3691710`,
    /// `ctrl_tick_base = 87599`, age ~= 0.1 s (12 ms sub-tick bound), so the
    /// scale is ~0.16; at the next shot's stale-punch age (1.19 s) the punch
    /// is far below the 0.01 drop threshold. Mirrors parser-side scaling.
    fn decayed(v: f64, age_s: f64) -> f64 {
        round3(v * (-18.18 * age_s).exp())
    }

    #[test]
    fn view_punch_decay_scales_and_drops() {
        // 12 ms bound after a fresh shot: punch nearly intact.
        let fresh = decayed(-1.779, 0.0127);
        assert!((fresh + 1.41).abs() < 0.01, "fresh shot scale, got {fresh}");
        // 1.19 s old (previous shot before the Kiryu kill): below 0.01, drops.
        let stale = decayed(-2.728, 1.187);
        assert!(stale.abs() < 0.01, "stale punch must decay away, got {stale}");
        // Age in the vrpTick clock: 2*tickbase - frac, clamped at 0.
        // (87599*2 - 175196.3691710)/128 = 0.01272... s.
        let age: f64 = ((2.0 * 87599.0) - 175196.3691710f64) / 128.0;
        assert!((age - 0.0127).abs() < 0.001, "age math, got {age}");
        // Negative ages (frac slightly ahead) clamp to 0 => scale 1.
        assert_eq!(decayed(-1.779, 0.0f64.max(-0.5)), -1.779);
    }
}

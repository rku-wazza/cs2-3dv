//! Voice and SOS sound packet handling (svc messages with no game-event arm).
//! These handlers only record packets; parsing stays in the observer dispatcher.

use crate::collector::Collector;
use source2_demo::prelude::*;
use source2_demo::proto::CMsgSosStartSoundEvent;
use source2_demo::proto::{CSvcMsgVoiceData, CSvcMsgVoiceInit};

pub(crate) fn on_sos_start(c: &mut Collector, ctx: &Context, msg: CMsgSosStartSoundEvent) -> ObserverResult {
    c.sos_starts.push((
        ctx.tick(),
        msg.soundevent_hash.unwrap_or(0),
        msg.source_entity_index.unwrap_or(-1),
        msg.seed.unwrap_or(0),
    ));
    Ok(())
}

pub(crate) fn on_voice_init(c: &mut Collector, _ctx: &Context, msg: CSvcMsgVoiceInit) -> ObserverResult {
    if let Some(codec) = msg.codec {
        if !codec.is_empty() {
            c.voice_codec = codec;
        }
    }
    Ok(())
}

// Each svc_VoiceData carries a snippet of a player speaking. In current CS2 the
// format is OPUS (48kHz mono, one packet per message). We store the raw packet
// by steamId (= xuid) and absolute tick, for the browser to decode and sync.

pub(crate) fn on_voice_data(c: &mut Collector, ctx: &Context, msg: CSvcMsgVoiceData) -> ObserverResult {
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
        c.voice_non_opus += 1;
        return Ok(());
    }
    let data = match audio.voice_data {
        Some(d) if !d.is_empty() => d,
        _ => return Ok(()),
    };
    if let Some(sr) = audio.sample_rate {
        if sr != 0 {
            c.voice_sample_rate = sr;
        }
    }
    // The xuid is the speaker steamID64, same identifier as gameplay.
    let steam = match msg.xuid {
        Some(x) if x != 0 => x.to_string(),
        _ => return Ok(()),
    };
    // Speech amplitude in this packet (feeds the timeline waveform).
    let level = audio.voice_level.unwrap_or(0.0);
    c.voice.push((steam, tick, level, data));
    Ok(())
}

/**
 * Normalized replay contract for the CS Demo Analyzer.
 *
 * This is the intermediate format between the demo parser and the 2D viewer.
 * The WASM parser (`packages/parser`) reads a .dem in the browser and
 * emits a `Replay`; the viewer only ever knows this schema, never the binary
 * demo. The Rust crate mirrors these same structs (see `lib.rs`), so change both
 * together.
 *
 * Coordinates: `x`/`y` are in game units (the same as the demo). The conversion
 * to radar pixels happens in the viewer, via a per-map calibration table.
 */

export type Side = 'CT' | 'T'

/** Winner of a round (raw field from the demo parser). */
export type RoundWinner = Side | null

export interface Replay {
  /** Map name (e.g. "de_dust2"). */
  map: string
  /** Demo tick rate (typically 64). */
  demoTickRate: number
  /** Effective tick rate after frame downsampling (e.g. 8 samples/s). */
  frameRate: number
  players: PlayerMeta[]
  /** Rounds in chronological order. */
  rounds: Round[]
  /** Timestamped player connection transitions, when available in the demo. */
  connections?: PlayerConnectionEvent[]
  /** Final score per team, placed by the side each team ended on. */
  finalScoreCt: number
  finalScoreT: number
  /** Clan name of each team, by the side it ended on. */
  finalCtName: string
  finalTName: string
  /** Match pauses (tactical timeouts and admin/tech pauses), in absolute ticks.
   *  Omitted (undefined) for replays parsed before this field existed. */
  pauses?: Pause[]
  /** The server's own SOS sound-event stream, verbatim: [tick, soundeventHash,
   *  sourceEntityIndex, seed]. Collected for future game-accurate audio; the
   *  hash -> name mapping is a later step. Omitted for older parses. */
  sosSounds?: [number, number, number, number][]
  /** Animation-state samples (every ~0.5 s): [tick, steamId, sequence, cycle,
   *  seqStartTime]. Collected for future character-model work. Omitted for
   *  older parses. */
  animSamples?: [number, string, number, number, number][]
  /** Generator version, useful for format migrations. */
  generatedBy: string
}

/** Per-round metadata included in the split summary (no heavy per-tick data). */
export interface RoundMeta {
  number: number
  freezeStartTick: number
  startTick: number
  decidedTick: number
  endTick: number
  postEndTick: number
  winner: RoundWinner
  reason: string
  scoreCt: number
  scoreT: number
  ctName: string
  tName: string
}

/** Per-player KDA delta for one round, used to build cumulative K/D without scanning events. */
export interface RoundKdaDelta {
  kills: number
  deaths: number
}

/** Pre-indexed throw row from the summary; round detail is fetched on demand. */
export interface ThrowIndexEntry {
  roundIndex: number
  roundNumber: number
  path: GrenadePath
}

/** Metadata-first replay summary: everything except heavy round detail/audio/anim blobs. */
export type ReplaySummary = Omit<Replay, 'rounds' | 'sosSounds' | 'animSamples'> & {
  rounds: RoundMeta[]
  roundKda: Record<string, RoundKdaDelta>[]
  throws: ThrowIndexEntry[]
}

export interface PlayerConnectionEvent {
  tick: number
  steamId: string
  connected: boolean
}

/** A pause in the match: a tactical timeout or an admin/technical pause. */
export interface Pause {
  startTick: number
  endTick: number
  /** "tactical" (a team timeout) or "technical" (admin / tech pause). */
  kind: 'tactical' | 'technical'
  /** Side that called a tactical timeout; absent for technical pauses. */
  side?: Side
}

export interface PlayerMeta {
  steamId: string
  name: string
  /** Side the player started on (sides swap at halftime). */
  startSide: Side
  /** CS2 competitive teammate color index (`m_iCompTeammateColor`): 0 green,
   *  1 yellow, 2 orange, 3 purple, 4 blue; -1 (or absent on older replays) when
   *  the player has no assigned color. */
  compColor?: number
  /** CS2 crosshair share code recorded on the player's controller, when present. */
  crosshairCode?: string
  /** The player's own viewmodel settings (viewmodel_fov + viewmodel_offset,
   *  replicated on the pawn). The viewer renders their POV with THEIR framing
   *  — exactly what they saw in-game. Absent on older replays. */
  viewmodelFov?: number
  viewmodelOffset?: [number, number, number]
}

export interface Round {
  /** Round number starting at 1 (in played order). */
  number: number
  /** Freeze/buy-period start. The round timeline (`Frame.t` and every event's
   * `t`) is measured from here, so `t = 0` is the start of freeze time. */
  freezeStartTick: number
  /** Tick when the round becomes playable (round goes live, after freeze time). */
  startTick: number
  /** Tick when the round was decided (win-status flip). Between this and
   * `endTick` is the post-round (reactions). Equals `endTick` when there is no
   * distinct post-round in the demo. */
  decidedTick: number
  /** Official end of the round (round_officially_ended). */
  endTick: number
  /** End of the round's playable window (start of the next round's freeze, or
   * the last sampled tick for the final round). Covers the post-round period. */
  postEndTick: number
  winner: RoundWinner
  /** Raw end reason code (`m_eRoundWinReason` from CS2). */
  reason: string | null
  /** Score per team entering this round (already placed by the current side). */
  scoreCt: number
  scoreT: number
  /** Clan name of each team entering this round, by the current side. */
  ctName: string
  tName: string
  /** Health damage per player (steamId -> total) this round. */
  damage: Record<string, number>
  /** Utility (HE + molotov/incendiary) health damage per player (steamId ->
   *  total) this round. A subset of `damage`; powers the utility impact view. */
  utilityDamage: Record<string, number>
  /** Lower-rate full snapshots for health, inventory and HUD state. */
  frames: Frame[]
  /** Optional per-demo-tick compact transforms. Absent in older replay data. */
  motion?: MotionFrame[]
  /** Round events (kills, bomb, etc.) in tick order. */
  events: GameEvent[]
  /** C4 states across the round, in chronological order. */
  bomb: BombKeyframe[]
  /** Flight arcs of grenades thrown in the round. */
  grenadePaths: GrenadePath[]
  /** Flashbang blinds in the round. */
  blinds: BlindFlash[]
  /** C4 defuse attempts in the round (drives the progress animation). */
  defuses: Defuse[]
  /** Weapons/grenades lying on the ground during the round (dropped items). */
  groundWeapons: GroundWeapon[]
  /** Items picked up during the buy window. Absent on replays parsed before this
   *  existed (old recents / `.cs2dv`), so guard with `?? []`. */
  purchases?: Purchase[]
  /** Breakable prop destructions in the round (windows, vents, bottles...).
   *  Absent on replays parsed before this existed, so guard with `?? []`. */
  propBreaks?: PropBreak[]
  /** Knife attack presses this round (drives the viewmodel's swing
   *  animation). Absent on older replays, so guard with `?? []`. */
  knifeAttacks?: KnifeAttack[]
}

/** A knife attack press by a player; `t` is seconds since the round freeze
 *  start. The demo records the press (weapon_fire) but not which swing
 *  variant the game picked, so the viewer plays a representative clip. */
export interface KnifeAttack {
  t: number
  steamId: string
}

/** A breakable prop entity destroyed during the round. `t` is seconds since
 *  the round freeze start; the position is the prop's origin in game units. */
export interface PropBreak {
  t: number
  x: number
  y: number
  z: number
}

/**
 * An item a player picked up during the buy window — a buy, a ground pickup, or a
 * teammate's drop. GOTV demos don't emit `item_purchase`, so buy and pickup look
 * alike; the buy view tells them apart via the per-frame money delta. Armor/kit
 * aren't here (no weapon label) — derive those from the inventory.
 */
export interface Purchase {
  tick: number
  /** Seconds since the round `freezeStartTick` (clamped to >= 0). */
  t: number
  steamId: string
  /** Same vocabulary as `PlayerState.weapon` (e.g. "AK-47", "Smoke"). */
  item: string
}

/**
 * A weapon or grenade dropped on the ground. The viewer draws its icon at
 * `x`/`y` while `startT <= currentT <= endT` (until someone picks it up or the
 * round ends).
 */
export interface GroundWeapon {
  /** Icon label, same vocabulary as `PlayerState.weapon` (e.g. "AK-47", "Smoke"). */
  label: string
  /** Position on the ground (game units). */
  x: number
  y: number
  /** Height (Z axis), for the multi-floor level filter. */
  z: number
  /** Seconds since the round `freezeStartTick` when it appears on the ground. */
  startT: number
  /** Seconds since the round `freezeStartTick` when it is picked up / the round ends. */
  endT: number
}

/**
 * A defuse attempt, start to finish. The viewer animates progress from `startT`
 * over `hasKit ? 5 : 10` seconds. If interrupted (`defused: false`) the
 * animation stops at `endT` and disappears; if completed it reaches 100% at `endT`.
 */
export interface Defuse {
  /** Seconds since the round `freezeStartTick` when the defuse started. */
  startT: number
  /** Seconds since the round `freezeStartTick` when it stopped (done or aborted). */
  endT: number
  defused: boolean
  hasKit: boolean
  steamId: string | null
}

/** A player blinded by a flash: the viewer fades the level from t to t+duration. */
export interface BlindFlash {
  t: number
  /** Total blind duration, in seconds. */
  duration: number
  /** The blinded player (victim). */
  steamId: string
  /** Who threw the flash (steamId64), when resolved; null otherwise. Lets the
   *  utility impact view attribute "enemies flashed" to a player. */
  flasherSteamId: string | null
}

/** Flight arc of a grenade, from throw to landing/detonation. */
export interface GrenadePath {
  kind: GrenadeKind
  /** Flight points (t in round seconds; x/y in game units). */
  points: { t: number; x: number; y: number; z: number }[]
  /** Who threw it (steamId64), when resolved. Powers the grenades finder
   *  (filter by player/side); null when the parser could not resolve it. */
  throwerSteamId: string | null
  /** Where it was thrown from, as in-game `getpos` prints it (eye position and
   *  view angles), so `setpos x y z;setang pitch yaw 0` repeats the throw. Absent
   *  in older replays or when the release could not be matched. */
  throw?: GrenadeThrow
}

/** A grenade release: eye position (feet + 64, or + 46 crouched; a jumpthrow
 *  from its takeoff point) and view angles in degrees, pitch up negative. */
export interface GrenadeThrow {
  x: number
  y: number
  z: number
  pitch: number
  yaw: number
  /** Released mid-air (a jumpthrow). */
  jump: boolean
  /** Crouched when released. */
  crouch: boolean
}

/**
 * C4 state from a moment in the round. The viewer takes the last keyframe with
 * `t <= currentT`: if `carried`, it draws the bomb on the carrier; if
 * `ground`/`planted`, at the position; if `gone`, it draws nothing.
 */
export interface BombKeyframe {
  t: number
  state: 'carried' | 'ground' | 'planted' | 'gone'
  /** Position on the ground/planted (game units). */
  x?: number
  y?: number
  /** Height (Z axis), for the multi-floor level filter (dropped/planted C4). */
  z?: number
  /** Carrier, when `carried`. */
  carrierSteamId?: string
  /** Bombsite of the planted bomb (0 = A, 1 = B, from CPlantedC4.m_nBombSite).
   *  Absent on older caches. */
  site?: number
}

export interface Frame {
  tick: number
  /** Seconds since the round `freezeStartTick` (t = 0 is the start of freeze). */
  t: number
  players: PlayerState[]
}

export interface MotionFrame {
  tick: number
  /** Seconds since round freeze start. */
  t: number
  players: PlayerMotion[]
}

export interface PlayerMotion {
  steamId: string
  x: number
  y: number
  z: number
  yaw: number
  pitch: number
  alive: boolean
  /** Crouch amount 0..1 (m_flDuckAmount); absent while standing. */
  duck?: number
  /** Authoritative scope state (CCSPlayerPawn.m_bIsScoped); absent when not scoped. */
  scoped?: boolean
  /** Camera punch angles (deg, pitch/yaw/roll) while recoil/flinch is active. */
  viewPunch?: [number, number, number]
  /** Aim punch angles (deg, pitch/yaw/roll) while recoil is active; absent in old cached JSONs. */
  aimPunch?: [number, number, number]
  /** Explicitly airborne (m_fFlags bit 0 cleared); absent when grounded. */
  air?: boolean
}

export interface PlayerState {
  steamId: string
  /** Coordinates in game units. */
  x: number
  y: number
  /** Height (Z axis). Used to filter the level in the heatmap of multi-floor maps. */
  z: number
  /** Aim direction in degrees (yaw). */
  yaw: number
  /** Recorded vertical view angle in degrees (negative looks up). */
  pitch?: number
  /** Crouch amount 0..1 (m_flDuckAmount); absent while standing. */
  duck?: number
  /** Authoritative scope state (CCSPlayerPawn.m_bIsScoped); absent when not scoped. */
  scoped?: boolean
  health: number
  alive: boolean
  side: Side
  /** Short label of the active weapon (e.g. "AK-47", "AWP", "HE"). */
  weapon: string
  /** Loaded rounds in the active firearm's clip; absent for non-firearms. */
  ammo?: number
  /** Reserve magazine count reported by the demo, when present. */
  reserve?: number
  /** The main gun stowed in the inventory (rifle/SMG/sniper/shotgun/MG, or a pistol
   *  if that's all they carry). Lets the UI keep showing the real weapon while the
   *  knife is out. Omitted when the player holds only a knife/grenades/C4/Zeus. */
  primary?: string
  money: number
  /** Current equipment value (weapons + utility + armor). The economy view reads
   *  it on the first live frame of each round to derive the team's buy. */
  equipValue: number
  /** Armor (0 to 100). */
  armor: number
  /** Has helmet (omitted when false). */
  helmet?: boolean
  /** Has defuse kit, CT only (omitted when false). */
  defuser?: boolean
  /** Camera punch angles (deg, pitch/yaw/roll) while recoil/flinch is active. */
  viewPunch?: [number, number, number]
  /** Aim punch angles (deg, pitch/yaw/roll) while recoil is active; absent in old cached JSONs. */
  aimPunch?: [number, number, number]
  /** Explicitly airborne (m_fFlags bit 0 cleared); absent when grounded. */
  air?: boolean
  /** Grenades in inventory, as short labels (omitted when empty). */
  grenades?: string[]
}

export type GameEventType =
  | 'kill'
  | 'bomb_planted'
  | 'bomb_defused'
  | 'bomb_exploded'
  | 'grenade'
  | 'shot'
  | 'footstep'
  | 'equip'
  | 'reload'
  | 'pickup'
  | 'jump'
  | 'damage'
  | 'zoom'
  | 'inspect'
  | 'plant_start'
  | 'notice'

export interface BaseEvent {
  type: GameEventType
  tick: number
  /** Seconds since the round `freezeStartTick`. */
  t: number
}

export interface KillEvent extends BaseEvent {
  type: 'kill'
  attackerSteamId: string | null
  victimSteamId: string
  assisterSteamId: string | null
  /** Assist was via flashbang (blinding the victim). */
  assistedFlash: boolean
  weapon: string
  dominated?: boolean
  revenge?: boolean
  attackerBlind?: boolean
  noScope?: boolean
  penetrated?: boolean
  thruSmoke?: boolean
  headshot: boolean
  /** Victim position at the moment of death (game units). */
  x: number
  y: number
  /** Height (Z axis) of the death, for the heatmap level filter. */
  z: number
}

export interface BombEvent extends BaseEvent {
  type: 'bomb_planted' | 'bomb_defused' | 'bomb_exploded'
  /** Steam ID of the player who caused the event, when applicable. */
  playerSteamId: string | null
}

export type GrenadeKind = 'smoke' | 'fire' | 'he' | 'flash' | 'decoy'

export interface GrenadeEvent extends BaseEvent {
  type: 'grenade'
  kind: GrenadeKind
  /** Detonation position (game units). */
  x: number
  y: number
  /** Height (Z axis) of the detonation, for the heatmap level filter. */
  z: number
  /** Effect end (seconds since the round `freezeStartTick`). For smoke/fire it comes
   *  from the expire pair; for he/flash it is a short fixed window. */
  endT: number
}

/** Gunfire shot (used to draw the tracer). */
export interface ShotEvent extends BaseEvent {
  type: 'shot'
  /** Fired weapon label and shooter, captured from the weapon_fire event. */
  weapon?: string
  /** Raw event item name (e.g. 'weapon_usp_silencer') — distinguishes
   * silenced from unsilenced variants of the same gun. */
  item?: string
  steamId?: string
  /** Shooter position (game units). */
  x: number
  y: number
  z?: number
  /** Aim direction at the shot (degrees). */
  yaw: number
  /** Vertical aim (degrees, negative = up) — the tracer needs it to leave
   *  the muzzle along the real ray instead of the horizon. */
  pitch?: number
}

export type GameEvent = KillEvent | BombEvent | GrenadeEvent | ShotEvent | FootstepEvent | EquipEvent | ReloadEvent | PickupEvent | JumpEvent | DamageEvent | ZoomEvent | PlantStartEvent | NoticeEvent | InspectEvent

/** Recorded player_footstep event (used to schedule footstep audio). */
export interface FootstepEvent extends BaseEvent {
  type: 'footstep'
  steamId?: string
  x: number
  y: number
  z: number
}

/** item_equip: a player switched to / drew this weapon (schedule the draw clip). */
export interface EquipEvent extends BaseEvent {
  type: 'equip'
  steamId?: string
  weapon: string
  x: number
  y: number
  z: number
}

/** weapon_reload: the player started reloading. */
export interface ReloadEvent extends BaseEvent {
  type: 'reload'
  steamId?: string
  weapon: string
  x: number
  y: number
  z: number
}

/** item_pickup / bomb pickup+drop: a weapon (or the C4) changed hands. */
export interface PickupEvent extends BaseEvent {
  type: 'pickup'
  steamId?: string
  weapon: string
  x: number
  y: number
  z: number
}

/** Jump takeoff/landing, detected from the pawn's on-ground flag (the demo has
 *  no jump game event). */
export interface JumpEvent extends BaseEvent {
  type: 'jump'
  steamId?: string
  x: number
  y: number
  z: number
  /** true = landing, false = takeoff. */
  land: boolean
}

/** Bullet impact (bullet_damage, paired with the same-tick player_hurt for the
 *  health amount). Direction = damage travel direction in game units. */
export interface DamageEvent extends BaseEvent {
  type: 'damage'
  attacker?: string
  victim?: string
  amount?: number
  distance: number
  dirX: number
  dirY: number
  dirZ: number
  noScope: boolean
  inAir: boolean
  penetrations: number
}

/** A player pressed the inspect key — recovered from the replicated
 *  m_bInspectPending animgraph input on the weapon entity. */
export interface InspectEvent extends BaseEvent {
  type: 'inspect'
  steamId?: string
}

/** weapon_zoom / weapon_zoom_rifle: a player toggled scope/ADS. */
export interface ZoomEvent extends BaseEvent {
  type: 'zoom'
  steamId?: string
}

/** bomb_beginplant / bomb_abortplant: the bomb plant was started (or aborted). */
export interface PlantStartEvent extends BaseEvent {
  type: 'plant_start'
  steamId?: string
  site: number
  abort: boolean
}

/** Round phase notices: 0=round start beep 1=final beep 2=buytime ended
 *  3=round time warning. */
export interface NoticeEvent extends BaseEvent {
  type: 'notice'
  kind: number
}

// ------------------------------------------------------------------ voice / comms

/**
 * Player voice extracted from the demo (in-game comms). Each packet is a raw
 * Opus frame (48kHz mono), positioned by absolute demo tick. The viewer decodes
 * and syncs it with gameplay: a packet at tick T plays at `T / tickRate` seconds
 * (same reference as the rounds' `startTick`/`endTick`).
 *
 * It comes outside `Replay` because it is binary (does not serialize to JSON);
 * the parser delivers the two side by side.
 */
export interface VoiceData {
  /** Packet sample rate (typically 48000). */
  sampleRate: number
  /** Demo tick rate: tick T equals `T / tickRate` seconds. */
  tickRate: number
  /** One track per player who spoke in the match. */
  tracks: VoiceTrack[]
}

export interface VoiceTrack {
  /** Speaker steamId64 (matches `PlayerMeta.steamId`). */
  steamId: string
  /** Opus packets in ascending tick order. */
  packets: VoicePacket[]
}

export interface VoicePacket {
  /** Absolute demo tick when the speech happened. */
  tick: number
  /** Speech level (voice_level) in dB; feeds the waveform. Closer to 0 is louder.
   *  Absent in demos parsed before the CLV2 format. */
  level?: number
  /** Raw Opus frame, directly decodable (48kHz mono). */
  data: Uint8Array
}

// ------------------------------------------------------------------ comments

/**
 * A user comment anchored to a moment of the replay and a point on the map.
 *
 * Comments are not part of the parsed `Replay` (the user authors them in the
 * viewer). They persist in IndexedDB keyed by demo id, and travel with the demo
 * inside the `.cs2dv` archive so whoever imports it sees the same annotations.
 */
/**
 * What a comment is anchored to over time. `point` (a clicked spot) and
 * `grenade` (fixed at the detonation) keep a constant position; `player` is
 * followed: during playback the comment tracks that player's interpolated
 * position.
 */
export type CommentAnchor =
  | { kind: 'point' }
  | { kind: 'player'; steamId: string }
  | { kind: 'grenade'; grenadeKind: GrenadeKind }
  /** A rectangular region: `(x, y)` is one corner, `(x2, y2)` the opposite one. */
  | { kind: 'area'; x2: number; y2: number }

/** Feedback flavor of a comment (coach-style); drives the icon shown on the map. */
export type CommentKind = 'note' | 'good' | 'bad' | 'warning' | 'idea'

export interface ReplayComment {
  /** Stable unique id (e.g. `crypto.randomUUID()`). */
  id: string
  /** Index into `Replay.rounds` (the raw array index, so it stays correct even
   *  with a knife round; the displayed label is derived separately). */
  roundIndex: number
  /** Seconds since the round `freezeStartTick` (same reference as `Frame.t`). */
  t: number
  /** How long the comment stays visible from `t`, in seconds (playback). */
  duration: number
  /** Anchor point in game units: the player's spot at `t`, the detonation point,
   *  or the clicked point. Used directly for fixed anchors, and as a fallback for
   *  a followed player when absent from the frame. */
  x: number
  y: number
  /** Height (Z axis) at the anchor, for multi-floor maps (omitted when unknown). */
  z?: number
  /** How the comment is positioned over time (follows a player, or stays put). */
  anchor: CommentAnchor
  /** Comment body. */
  text: string
  /** Feedback flavor (defaults to `note` when absent). */
  kind?: CommentKind
  /** Area comments only: draw the text inside the rectangle instead of as a label
   *  hugging its edge. Defaults to false. */
  textInside?: boolean
  /** Optional author display name (free text; the app has no accounts). */
  author?: string
  /** Epoch in ms when the comment was created. */
  createdAt: number
  /** Epoch in ms of the last edit (absent until edited). */
  updatedAt?: number
}

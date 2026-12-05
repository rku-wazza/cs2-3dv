import { memo } from 'react'
import type { HudPlayerState } from './RosterSidebar'
import { equipmentIcon, rosterWeapon } from './hudShared'

/** Bottom-left spectator card inside the viewer: followed player's name,
 * weapon and carried equipment, health and ammo. */
export const SpectatorCard=memo(function SpectatorCard({hudPlayer,hudPlayerId,playerMeta,bombCarried}:{
  hudPlayer:HudPlayerState
  hudPlayerId:string
  playerMeta:(steamId:string|null)=>string
  bombCarried:boolean
}){
  return <div className={`spectator-player-card ${hudPlayer.side==='T'?'side-t':'side-ct'}`}><div className="focus-player"><small>Spectating:</small><strong>{playerMeta(hudPlayerId)}</strong><span className="spectator-weapon" title="Held weapon and carried equipment">{equipmentIcon(rosterWeapon(hudPlayer))&&<img className="spectator-active-weapon" src={equipmentIcon(rosterWeapon(hudPlayer))!} alt={rosterWeapon(hudPlayer)}/>}{hudPlayer.helmet&&<img className="spectator-item-icon" src="/icons/cs2/armor_helmet.svg" alt="Helmet" title="Helmet"/>}{hudPlayer.defuser&&<img className="spectator-item-icon" src="/icons/cs2/defuser.svg" alt="Defuse kit" title="Defuse kit"/>}{bombCarried&&<img className="spectator-item-icon" src="/icons/cs2/c4.svg" alt="Bomb" title="Bomb"/>}</span></div><div><small>HEALTH</small><strong>{hudPlayer.health}</strong></div><div><small>AMMO</small><strong>{hudPlayer.ammo??'--'}/{hudPlayer.reserve??'--'}</strong></div></div>
})

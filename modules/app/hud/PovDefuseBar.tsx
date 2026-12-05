import { memo } from 'react'
import type { Defuse } from '../schema'

/** CS2's classic center defuse bar — shown inside the viewer frame only when
 * the POV follows the defusing player. */
export const PovDefuseBar=memo(function PovDefuseBar({defuse,timeLeft,done,progress}:{
  defuse:Defuse
  timeLeft:number
  done:boolean
  progress:number
}){
  return <div className="pov-defuse-bar">
    <img src="/icons/cs2/defuser.svg" alt=""/>
    <span className="pov-defuse-label">{defuse.hasKit?'Defusing with a Defuse Kit':'Defusing...'}</span>
    <span className="pov-defuse-time">{'0:'+String(Math.max(0,Math.ceil(timeLeft))).padStart(2,'0')}</span>
    <div className="pov-defuse-progress"><i style={{width:`${done?100:progress}%`}}/></div>
  </div>
})

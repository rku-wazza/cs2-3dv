// Recorded POV crosshair overlay: draws the player's recorded CS2
// crosshair code onto a canvas overlay; neutral reticle fallback.
import { memo, useEffect, useMemo, useRef } from 'react'
import { radarCalibration, radarPoint } from '../mapCalibration'
import { crosshairDrawing, decodeCrosshair, fitCrosshair } from '@setposgg/cs2-crosshair'
import { crosshairToCanvas } from '@setposgg/cs2-crosshair/renderers'
export const RecordedCrosshair=memo(function RecordedCrosshair({code}:{code?:string}) {
  const ref=useRef<HTMLCanvasElement>(null)
  useEffect(()=>{
    const canvas=ref.current,decoded=code?decodeCrosshair(code):null
    if(!canvas||!decoded)return
    const draw=()=>{
      const width=Math.max(1,Math.round(canvas.clientWidth)),height=Math.max(1,Math.round(canvas.clientHeight))
      if(canvas.width!==width)canvas.width=width
      if(canvas.height!==height)canvas.height=height
      const context=canvas.getContext('2d')
      if(!context)return
      context.clearRect(0,0,width,height)
      crosshairToCanvas(context,crosshairDrawing(fitCrosshair(decoded,height),{width,height}))
    }
    const observer=new ResizeObserver(draw)
    observer.observe(canvas);draw()
    return()=>observer.disconnect()
  },[code])
  if(code&&decodeCrosshair(code))return <canvas ref={ref} className="recorded-crosshair" aria-label="Recorded player crosshair" title="Crosshair style and color read from this player's recorded CS2 crosshair code." />
  return <div className="crosshair" aria-label="Recorded aim direction" title="No supported crosshair code was found in the demo; showing a neutral center reticle." />
})

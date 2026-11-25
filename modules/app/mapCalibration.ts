export type RadarCalibration = { scale: number; posX: number; posY: number; radar: string; lower?: { maxZ: number; radar: string } }

// The radar images and overview transforms are already bundled with this project.
// `posX`/`posY` are the top-left world coordinates from the CS2 map overview.
export const radarCalibration: Record<string, RadarCalibration> = {
  de_dust2: { radar: '/maps/de_dust2_radar.png', scale: 4.4, posX: -2476, posY: 3239 },
  de_mirage: { radar: '/maps/de_mirage_radar.png', scale: 5, posX: -3230, posY: 1713 },
  de_inferno: { radar: '/maps/de_inferno_radar.png', scale: 4.9, posX: -2087, posY: 3870 },
  de_nuke: { radar: '/maps/de_nuke_radar.png', scale: 7, posX: -3453, posY: 2887, lower: { maxZ: -495, radar: '/maps/de_nuke_lower_radar.png' } },
  de_ancient: { radar: '/maps/de_ancient_radar.png', scale: 5, posX: -2953, posY: 2164 },
  de_anubis: { radar: '/maps/de_anubis_radar.png', scale: 5.22, posX: -2796, posY: 3328 },
  de_overpass: { radar: '/maps/de_overpass_radar.png', scale: 5.2, posX: -4831, posY: 1781 },
  de_cache: { radar: '/maps/de_cache_radar.png', scale: 5.5, posX: -2000, posY: 3250 },
  de_vertigo: { radar: '/maps/de_vertigo_radar.png', scale: 4, posX: -3168, posY: 1762, lower: { maxZ: 11700, radar: '/maps/de_vertigo_lower_radar.png' } },
}

export function radarPoint(map: string, x: number, y: number) {
  const cal = radarCalibration[map]
  if (!cal) return null
  return { x: (x - cal.posX) / (cal.scale * 1024), y: (cal.posY - y) / (cal.scale * 1024) }
}

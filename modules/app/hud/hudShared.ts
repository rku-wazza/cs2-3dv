// Shared HUD helpers: weapon/equipment icon mapping used by the 2D label
// pass, the roster sidebar and the killfeed.
import type { PlayerState } from '../schema'

export const KNIFE_ACTIVE = new Set(['Faca','Bayonet Knife','Bowie Knife','Butterfly Knife','Classic Knife','Falchion Knife','Flip Knife','Gut Knife','Huntsman Knife','Karambit','Kukri Knife','M9 Bayonet','Navaja Knife','Nomad Knife','Paracord Knife','Shadow Daggers','Skeleton Knife','Stiletto Knife','Survival Knife','Talon Knife','Ursus Knife'])
export const typeName: Record<string, string> = { smoke: 'Smoke', fire: 'Molotov / Incendiary', he: 'HE grenade', flash: 'Flashbang', decoy: 'Decoy' }
export const kindColor: Record<string, string> = { smoke: '#8fa6b3', fire: '#ff7449', he: '#e8b552', flash: '#f0e58b', decoy: '#ab83df' }
export function rosterWeapon(player: PlayerState) { if(player.weapon==='Faca') return player.side==='T'?'knife_t':'knife'; return player.weapon||player.primary||'--' }
export function rosterGun(player: PlayerState) { const active=player.weapon||''; return player.primary || ((['Smoke','Flash','HE','Molotov','Incendiary','Decoy','C4','Knife','Zeus'].includes(active)||KNIFE_ACTIVE.has(active))?'--':active||'--') }

export function equipmentIcon(label:string) {
  const value=label.toLowerCase().replace(/^weapon[_-]?/,'').replace(/[^a-z0-9]+/g,'')
  const aliases:Record<string,string>={
    'ak47':'ak47',
    // knives: raw demo strings (knife_butterfly …) and label slugs both land here
    'knifebutterfly':'knife_butterfly','butterflyknife':'knife_butterfly',
    'bayonetknife':'bayonet','bayonet':'bayonet','m9bayonet':'knife_m9_bayonet','knifem9':'knife_m9_bayonet',
    'karambit':'knife_karambit','bowieknife':'knife_bowie','knifebowie':'knife_survival_bowie',
    'falchionknife':'knife_falchion','flipknife':'knife_flip','gutknife':'knife_gut',
    'huntsmanknife':'knife_tactical','kukriknife':'knife_kukri','navajaknife':'knife_gypsy_jackknife',
    'nomadknife':'knife_canis','paracordknife':'knife_cord','shadowdaggers':'knife_push',
    'skeletonknife':'knife_skeleton','stilettoknife':'knife_stiletto','survivalknife':'knife_outdoor',
    'ursusknife':'knife_ursus','classic':'knife_css','classicknife':'knife_css',
    'knifecss':'knife_css','knifecanis':'knife_canis','knifeoutdoor':'knife_outdoor',
    'knifem9bayonet':'knife_m9_bayonet','knifeflicflac':'knife_flip',
    'survivalbowie':'knife_survival_bowie','gypsyjackknife':'knife_gypsy_jackknife',
    'talonknife':'knife_widowmaker','widowmaker':'knife_widowmaker',
    'knifeursus':'knife_ursus','knifestiletto':'knife_stiletto',
    'knifeskeleton':'knife_skeleton','knifepush':'knife_push','knifecord':'knife_cord',
    'knifekarambit':'knife_karambit','knifekukri':'knife_kukri','knifegypsyjackknife':'knife_gypsy_jackknife',
    'knifesurvivalbowie':'knife_survival_bowie','knifefalchion':'knife_falchion','knifeflip':'knife_flip',
    'knifegut':'knife_gut','knifetactical':'knife_tactical','knifegg':'knifegg',
    'm4a1':'m4a1','m4a1s':'m4a1_silencer','m4a4':'m4a1','usp':'usp_silencer','usps':'usp_silencer','uspsilencer':'usp_silencer','usp-s':'usp_silencer','glock18':'glock','glock':'glock','dualberettas':'elite','berettas':'elite','elite':'elite','p2000':'hkp2000','hkp2000':'hkp2000','five-seven':'fiveseven','fiveseven':'fiveseven','five7':'fiveseven','cz75':'cz75a','cz75a':'cz75a','mp5':'mp5sd','mp5sd':'mp5sd','sg553':'sg556','sg556':'sg556','ssg08':'ssg08','scout':'ssg08','he':'hegrenade','hegrenade':'hegrenade','grenade':'hegrenade','flash':'flashbang','flashbang':'flashbang','smoke':'smokegrenade','smokegrenade':'smokegrenade','molotov':'molotov','incendiary':'incgrenade','incgrenade':'incgrenade','fire':'molotov','decoy':'decoy','c4':'c4','bomb':'c4','knife':'knife','knifet':'knife_t','knifect':'knife','faca':'knife','zeus':'taser','taser':'taser','awp':'awp','aug':'aug','famas':'famas','galilar':'galilar','galil':'galilar','m249':'m249','negev':'negev','nova':'nova','p250':'p250','deagle':'deagle','deserteagle':'deagle','tec9':'tec9','mp7':'mp7','mp9':'mp9','mac10':'mac10','ump45':'ump45','p90':'p90','bizon':'bizon','xm1014':'xm1014','mag7':'mag7','sawedoff':'sawedoff','revolver':'revolver','scar20':'scar20','g3sg1':'g3sg1','m4a1silencer':'m4a1_silencer','m4a1silenced':'m4a1_silencer'
  }
  const file=aliases[value]??aliases[label.toLowerCase().replace(/[^a-z0-9]/g,'')]
  return file?`/icons/cs2/${file}.svg`:null
}

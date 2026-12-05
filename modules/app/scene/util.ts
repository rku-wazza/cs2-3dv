// Shared point/frame lookup helpers (binary searches over sorted demo data).
export function firstPointAtOrAfter<T extends {t:number}>(points: readonly T[], time: number) {
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].t<time)low=mid+1;else high=mid}
  return low
}

export function firstPointAfter<T extends {t:number}>(points: readonly T[], time: number) {
  let low=0,high=points.length
  while(low<high){const mid=(low+high)>>>1;if(points[mid].t<=time)low=mid+1;else high=mid}
  return low
}

export function latestAtOrBefore<T extends {tick:number}>(items: readonly T[] | undefined, tick: number): T | undefined {
  if(!items?.length)return undefined
  let low=0,high=items.length
  while(low<high){const mid=(low+high)>>>1;if(items[mid].tick<=tick)low=mid+1;else high=mid}
  return items[low-1]
}

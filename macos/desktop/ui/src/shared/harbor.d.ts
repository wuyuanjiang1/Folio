import type { Entry } from '../bridge'
export interface HarborData {
  devices: Entry[]
  places: (Entry & {device:string})[]
  query: string
  omitted: number
  loading: boolean
  go: (path: string)=>void
}
export function harbor(data:HarborData): HTMLElement

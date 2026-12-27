import type { LibraryRequest, LibraryEntry, LocalRequest } from './library.js'

export type Place = {
  device: string
  path: string
  name: string
  label: string
  title: string
  online: boolean
  writable: boolean
}
export type PlacesSnapshot = {
  self: string
  admin: boolean
  canTransfer: boolean
  queueKey?: string
  generation?: string
  inboxes: Place[]
  pins: Place[]
}
export type InitialFile = { path: string; size: number; file?: File; token?: string }
export type SendOptions = {
  initial?: InitialFile[]
  entries?: LibraryEntry[]
  to?: string
  target?: string
  pickOnly?: 'pin' | 'inbox'
}
export type FolderTarget = Place & { dir: true }
export function forgetDestinations(): void
export type Delivery = {
  send: (options?: SendOptions) => void
  fromMenu: () => Promise<void>
  local: (req: LocalRequest) => Promise<unknown>
  dispose: (options?: { forget?: boolean }) => void
  mountQuick: (host: HTMLElement) => () => void
  clipboard: () => void
  configure: () => void
  places: () => Promise<PlacesSnapshot>
  pin: (place: { device: string; path: string }, enabled?: boolean) => Promise<PlacesSnapshot>
  inbox: (place: { device: string; path: string }, enabled?: boolean) => Promise<PlacesSnapshot>
}
export function createDelivery(options: {
  pairingKey?: string
  call: (req: LibraryRequest) => Promise<unknown>
  invoke: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>
  local: (req: LocalRequest) => Promise<unknown>
  listen?: (name: string, cb: (event: { payload: unknown }) => void) => Promise<() => void>
  notify?: (message: string) => void
  onSent?: () => void
  onFolder?: (folder: FolderTarget) => void
}): Delivery

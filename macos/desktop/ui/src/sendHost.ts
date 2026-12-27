import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import { library, localTasks } from './bridge'
import type { LocalRequest } from './shared/library.js'
import {
  createDelivery,
  forgetDestinations,
  type Delivery,
  type PlacesSnapshot,
  type SendOptions,
} from './shared/delivery.js'

type FolderTarget = Parameters<NonNullable<Parameters<typeof createDelivery>[0]['onFolder']>>[0]
type Handlers = {
  notify: (text: string) => void
  onSent: () => void
  onFolder?: (folder: FolderTarget) => void
}

// One delivery instance per pairing identity, owned above page navigation.
// Views hold only the stable forwarders below, so a disposed instance is never called.
let current: { key: string; instance: Delivery } | undefined
let handlers: Handlers = {
  notify: () => {},
  onSent: () => {},
}

export function setDeliveryHandlers(next: { notify: (text: string) => void; onSent: () => void; onFolder?: (folder: FolderTarget) => void }) {
  handlers = { ...handlers, ...next }
}

function isCurrent(key: string, instance: Delivery) {
  return current?.key === key && current.instance === instance
}

export function acquireDelivery(key: string): Delivery {
  if (current?.key === key) return current.instance
  // A changed pairing identity is an explicit account boundary: never carry the
  // previous pairing's persisted queue or tickets over. An instance that is only
  // being released by unmount (unpair/pagehide) is already gone via releaseDelivery.
  if (current) releaseDelivery({ forget: true })
  const instance = createDelivery({
    pairingKey: key,
    call: (req) => {
      if (!isCurrent(key, instance)) return Promise.reject(new Error('配对已变更，请重新选择文件'))
      return library(req)
    },
    invoke: (cmd, args) => {
      if (!isCurrent(key, instance) && cmd !== 'release_send_files' && cmd !== 'forget_send_files')
        return Promise.reject(new Error('配对已变更，请重新选择文件'))
      return invoke(cmd, args)
    },
    local: (req) => {
      if (!isCurrent(key, instance)) return Promise.reject(new Error('配对已变更，请重新选择文件'))
      return localTasks(req)
    },
    listen: (name, cb) => listen(name, (event) => cb({ payload: event.payload })),
    notify: (text) => handlers.notify(text),
    onSent: () => handlers.onSent(),
    onFolder: (folder) => handlers.onFolder?.(folder),
  })
  current = { key, instance }
  return instance
}

export { forgetDestinations }

export function releaseDelivery(options?: { forget?: boolean }) {
  const active = current
  current = undefined
  active?.instance.dispose(options)
}

// Closing or refreshing the window (not macOS hide-on-close, which keeps the page
// alive) tears down listeners and returns live native file tokens while keeping
// the 7-day journal/tickets for the next launch. Explicit unpair or pairing change
// above passes { forget: true } to erase persisted tasks and tickets.
window.addEventListener('pagehide', () => releaseDelivery())

export const deliveryBridge = {
  send(options?: SendOptions) {
    current?.instance.send(options)
  },
  fromMenu(): Promise<void> {
    return current ? current.instance.fromMenu() : Promise.resolve()
  },
  local(req: LocalRequest): Promise<unknown> {
    return current ? current.instance.local(req) : localTasks(req)
  },
  mountQuick(host: HTMLElement): () => void {
    return current ? current.instance.mountQuick(host) : () => {}
  },
  clipboard(): void {
    current?.instance.clipboard()
  },
  configure(): void {
    current?.instance.configure()
  },
  places(): Promise<PlacesSnapshot> {
    return current ? current.instance.places() : Promise.reject(new Error('请先完成配对。'))
  },
  pin(place: { device: string; path: string }, enabled = true): Promise<PlacesSnapshot> {
    return current
      ? current.instance.pin(place, enabled)
      : Promise.reject(new Error('请先完成配对。'))
  },
}

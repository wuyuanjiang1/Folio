export type LibraryTab = 'search' | 'saved' | 'recent' | 'transfers'
export type Ref = { device: string; path: string }
export type LibraryEntry = Ref & {
  name: string
  label: string
  dir: boolean
  size: number
  modified: string
  online: boolean
  last: string
  writable: boolean
  starred: boolean
  visited?: string
  missing?: boolean
}
export type LibraryStart = {
  tab: LibraryTab
  query?: string
  folder?: Ref & { label?: string; online?: boolean; last?: string }
  selection?: LibraryEntry[]
}
export type LibraryRequest = { op: string; [key: string]: unknown }
export type LocalRequest =
  | { op: 'tasks' }
  | { op: 'control'; id: string; action: 'pause' | 'resume' | 'retry' | 'cancel' | 'dismiss' }
export function mountLibrary(
  host: HTMLElement,
  options: LibraryStart & {
    call: (req: LibraryRequest) => Promise<unknown>
    local: (req: LocalRequest) => Promise<unknown>
    download: (items: LibraryEntry[]) => Promise<boolean | null>
    send?: (options?: { entries?: LibraryEntry[]; to?: string; target?: string }) => void
    navigate: (tab: LibraryTab) => void
    open: (item: LibraryEntry) => void
    reveal: (item: Ref) => void
  },
): () => void

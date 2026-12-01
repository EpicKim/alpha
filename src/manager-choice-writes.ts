import type { ManagerChoice } from '../shared/manager-models'
import { api, ApiError } from './workspace'

// Draft IDs and the unconfirmed write belong to this tab and survive reloads.
const pendingKey = 'alpha.manager.pendingModelChoice'
const draftKey = (id: string) => 'alpha.manager.draftModel.' + id
interface Selection { token: string; id: string; draft: boolean; workspacePath: string; choice: ManagerChoice }
let tail: Promise<void> = Promise.resolve()

function read<T>(key: string): T | undefined {
  try { return JSON.parse(sessionStorage.getItem(key) ?? 'null') ?? undefined } catch { return undefined }
}
export function draftSelection(id: string) { return read<ManagerChoice>(draftKey(id)) }
export function clearDraftSelection(id: string) { sessionStorage.removeItem(draftKey(id)) }
export function pendingSelection() { return read<Selection>(pendingKey) }

async function persist(selection: Selection) {
  const { id, draft, choice } = selection
  const path = draft ? '/manager/settings/model-choice' : '/manager/chats/' + encodeURIComponent(id) + '/choice'
  const record = JSON.stringify(selection)
  function acknowledge() {
    if (sessionStorage.getItem(pendingKey) === record) sessionStorage.removeItem(pendingKey)
  }
  try {
    const saved = await api<ManagerChoice>(path, 'PUT', { modelChoice: choice, workspacePath: selection.workspacePath })
    if (draft) sessionStorage.setItem(draftKey(id), JSON.stringify(saved))
    acknowledge()
    return saved
  } catch (err) {
    // A rejected model or missing chat cannot be recovered by replaying it on every mount.
    if (err instanceof ApiError && [400, 404].includes(err.status)) acknowledge()
    throw err
  }
}

function serialize<T>(action: () => Promise<T>) {
  const write = tail.then(action)
  tail = write.then(() => {}, () => {})
  return write
}

export async function saveSelection(id: string, draft: boolean, choice: ManagerChoice, workspacePath: string) {
  // Another conversation cannot edit until restoreSelections has finished. Only the
  // latest full selection for the current conversation needs replay after a reload.
  const selection = { token: crypto.randomUUID(), id, draft, choice, workspacePath }
  sessionStorage.setItem(pendingKey, JSON.stringify(selection))
  return serialize(() => persist(selection))
}

export function restoreSelections() {
  return serialize(async () => {
    const selection = pendingSelection()
    if (selection) await persist(selection)
  })
}

export const egoSite = 'https://lite.ego.app/'
// Stored chat ID, also used in existing bookmarks and installation history.
export const egoInstallChat = 'alpha-install-ego-lite'
export const egoInstallRequest = 'Set up ego lite for me: https://github.com/citrolabs/ego-lite\n\nRead `skills/ego-browser/references/install.md` and follow the steps to install ego lite.'
export type EgoState = 'missing' | 'ready' | 'setup' | 'error'
export interface EgoDependency { state: EgoState; detail?: string }

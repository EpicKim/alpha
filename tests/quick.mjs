import { spawnSync } from 'node:child_process'

const quickTests = [
  'server/context-window.test.ts',
  'server/computer-use-permissions.test.ts',
  'server/manager-models.test.ts',
  'server/model-input.test.ts',
  'server/run-summary.test.ts',
  'server/team-context.test.ts',
  'server/tool-prompt.test.ts',
  'server/workspace-trash.test.ts',
]

// Node reads test options only before the file list. Keep full-suite files isolated.
const options = process.argv.slice(2)
const all = options[0] === '--all'
if (all) options.shift()
else options.unshift('--experimental-test-isolation=none')
const files = all ? ['server/*.test.ts'] : quickTests
const result = spawnSync(process.execPath, ['--import', 'tsx', '--test', ...options, ...files], { stdio: 'inherit' })
if (result.error) throw result.error
process.exitCode = result.status ?? 1

import { execFileSync, execSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'

// This runs before tsx or any other project dependency is available.
const locked = JSON.parse(readFileSync('package-lock.json', 'utf8')).packages
function installed() {
  try {
    const packages = JSON.parse(readFileSync('node_modules/.package-lock.json', 'utf8')).packages
    return Object.entries(locked).every(([path, pkg]) => {
      if (!path || (pkg.os && !pkg.os.includes(process.platform)) || (pkg.cpu && !pkg.cpu.includes(process.arch))) return true
      const local = packages[path]
      return local?.version === pkg.version && local.integrity === pkg.integrity && existsSync(`${path}/package.json`)
    })
  } catch { return false }
}

if (!installed()) {
  console.log('Installing Alpha dependencies...')
  execSync('npm ci --include=dev --include=optional --prefer-offline --no-audit --no-fund', { stdio: 'inherit' })
}

// Electron ships its binary separately. The installer checks the cached version first.
execFileSync(process.execPath, ['node_modules/electron/install.js'], { stdio: 'inherit' })

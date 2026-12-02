const { app, BrowserWindow, dialog, shell, session } = require('electron')
const { fork } = require('node:child_process')
const path = require('node:path')

const port = app.isPackaged ? Number(process.env.PORT ?? 4317) : 5566
const origin = `http://127.0.0.1:${port}`
let backend
let window
let quitting = false

function fail(message) {
  if (quitting) return
  dialog.showErrorBox('Alpha 无法启动', message)
  app.quit()
}

function startBackend() {
  const root = app.getAppPath()
  const child = fork(path.join(root, 'server', 'index.mjs'), ['--production', '--desktop'], {
    cwd: root,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', PORT: String(port) },
    execArgv: [],
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  })
  backend = child
  return new Promise((resolve, reject) => {
    let ready = false
    const timeout = setTimeout(() => reject(new Error('等待本机服务启动超时。')), 60000)
    child.on('message', message => {
      if (message?.type === 'ready' && /^[0-9a-f]{64}$/.test(message.desktopToken)) {
        clearTimeout(timeout)
        ready = true
        resolve(message.desktopToken)
      } else if (message === 'port-in-use') {
        reject(new Error(`端口 ${port} 已被占用。请关闭占用端口的程序，或通过 PORT 指定可用端口。`))
      }
    })
    child.once('error', reject)
    child.once('close', () => {
      clearTimeout(timeout)
      backend = undefined
      if (quitting) app.quit()
      else if (ready) fail('本机服务已停止，请重新打开 Alpha。')
      else reject(new Error('本机服务启动失败。'))
    })
  })
}

async function openWindow() {
  if (quitting || window) return
  const win = new BrowserWindow({
    title: 'Alpha', width: 1280, height: 850, show: false, autoHideMenuBar: true,
    icon: path.join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'alpha.png'),
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  })
  win.webContents.on('before-input-event', (event, input) => {
    const shortcut = process.platform === 'darwin' ? input.meta && !input.control : input.control && !input.meta
    if (input.type !== 'keyDown' || !shortcut || input.alt || input.isComposing) return
    const level = win.webContents.getZoomLevel()
    let next
    if (input.key === '+' || input.key === '=' || input.code === 'NumpadAdd') next = Math.min(5, level + 1)
    else if (input.key === '-' || input.code === 'NumpadSubtract') next = Math.max(-3, level - 1)
    else if (input.key === '0') next = 0
    else return
    event.preventDefault()
    win.webContents.setZoomLevel(next)
  })
  window = win
  win.on('closed', () => { window = undefined })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(?:https?:\/\/|mailto:|tel:)/i.test(url)) void shell.openExternal(url).catch(console.error)
    return { action: 'deny' }
  })
  function guardNavigation(event) {
    if (!event.isMainFrame) return
    const url = new URL(event.url)
    if (url.origin !== origin || url.pathname !== '/') event.preventDefault()
  }
  win.webContents.on('will-frame-navigate', guardNavigation)
  win.webContents.on('will-redirect', guardNavigation)
  try {
    await win.loadURL(origin)
    if (!win.isDestroyed()) {
      win.maximize()
      win.show()
    }
  } catch {
    if (!win.isDestroyed()) fail(app.isPackaged ? '工作台加载失败。' : '请先运行 npm run dev，确认本机 5566 端口的工作台已启动。')
  }
}

function focusWindow() {
  if (!window) return
  if (window.isMinimized()) window.restore()
  window.show()
  window.focus()
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('before-quit', event => {
    if (backend) {
      event.preventDefault()
      if (!quitting) {
        const child = backend
        if (child.connected) child.disconnect()
        setTimeout(() => { if (backend === child) child.kill() }, 8000).unref()
      }
    }
    quitting = true
  })
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit() })
  app.whenReady().then(async () => {
    if (process.platform === 'darwin') {
      app.dock.setIcon(path.join(app.getAppPath(), app.isPackaged ? 'dist' : 'public', 'xiao-a-icon.png'))
    }
    session.defaultSession.setPermissionRequestHandler((_contents, permission, callback, details) => {
      callback(permission === 'clipboard-sanitized-write' && details.isMainFrame && new URL(details.requestingUrl).origin === origin)
    })
    session.defaultSession.setPermissionCheckHandler((_contents, permission, requestingOrigin) =>
      permission === 'clipboard-sanitized-write' && requestingOrigin === origin)
    if (app.isPackaged) {
      const token = await startBackend()
      session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
        const headers = details.requestHeaders
        for (const name of Object.keys(headers)) {
          if (name.toLowerCase() === 'x-alpha-desktop') delete headers[name]
        }
        const contents = window?.webContents
        if (contents && details.webContentsId === contents.id && new URL(details.url).origin === origin
          && (details.resourceType === 'mainFrame' || (details.frame === contents.mainFrame && details.initiatorOrigin === origin))) {
          headers['X-Alpha-Desktop'] = token
        }
        callback({ requestHeaders: headers })
      })
    }
    if (quitting) return
    function showWorkbench() {
      if (window) focusWindow()
      else void openWindow()
    }
    app.on('activate', showWorkbench)
    app.on('second-instance', showWorkbench)
    await openWindow()
  }).catch(error => fail(error.message))
}

import assert from 'node:assert/strict'

export const base = 'http://127.0.0.1:5566'

function isolateSharedPreferences() {
  const request = window.fetch.bind(window)
  window.fetch = async (url, init) => {
    if (url === '/api/workspaces/history') {
      let snapshot = JSON.parse(sessionStorage.getItem('testWorkspaceHistory') ?? '{"revision":0,"history":null}')
      if (init?.method === 'POST') {
        const { revision, history } = JSON.parse(init.body)
        if (revision !== snapshot.revision) return Response.json({}, { status: 409 })
        snapshot = { revision: revision + 1, history }
        sessionStorage.setItem('testWorkspaceHistory', JSON.stringify(snapshot))
      }
      return Response.json(snapshot)
    }
    if (url === '/api/client-preferences') {
      const stored = JSON.parse(sessionStorage.getItem('testClientPreferences') ?? '{}')
      if (init?.method === 'POST') {
        const body = JSON.parse(init.body)
        if ('importOnly' in body) return Response.json({}, { status: 400 })
        for (const [key, value] of Object.entries(body.values)) {
          if (value === null) delete stored[key]
          else stored[key] = value
        }
        sessionStorage.setItem('testClientPreferences', JSON.stringify(stored))
      }
      return Response.json(stored)
    }
    return request(url, init)
  }
}

// Run a scenario via ego-browser nodejs -e "await import('file:///.../tests/<scenario>.ego.mjs')".
export async function scenario(name, run, setup) {
  const task = await taskSpace('alpha ' + name + ' ' + crypto.randomUUID())
  try {
    const page = task.page('p1')
    // Limit the fixture and its preference changes to this tab, including across reloads.
    const source = `if (location.origin === ${JSON.stringify(base)}) {
      Object.defineProperty(window, 'localStorage', { value: sessionStorage });
      (${isolateSharedPreferences.toString()})();
      ${setup ? '(' + setup.toString() + ')()' : ''}
    }`
    await page.cdp('Page.addScriptToEvaluateOnNewDocument', { source })
    await run(page)
    console.log(name + ' passed')
  } finally { await task.finish({ keep: [] }) }
}

export async function send(page, text) {
  await page.fill('[aria-label="消息"]', text)
  await click(page, '[aria-label="发送消息"]:not(:disabled)')
  await waitForMessage(page, text)
}

export function waitForMessage(page, text) {
  return page.waitForFunction(value => document.querySelector('[role=log]')?.innerText.includes(value), text, { timeout: 30000 })
}

export async function click(page, selector) {
  await page.waitForSelector(selector, { state: 'visible' })
  await page.click(selector)
}

export async function fixture(prefix) {
  const response = await fetch(base + '/api/manager/models')
  assert.ok(response.ok)
  const { defaultModel } = await response.json()
  const match = /^(.*)-(\d+)$/.exec(defaultModel)
  assert.equal(match?.[1], prefix, 'Start the matching isolated fixture on port 5566 first')
  return { defaultModel, provider: 'http://127.0.0.1:' + match[2] }
}

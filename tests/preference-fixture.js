import { refreshPreferences } from '../src/client-preferences'

export async function mockPreferences(values = {}, onSave = () => {}) {
  const request = window.fetch
  window.fetch = async (url, init) => {
    if (url !== '/api/client-preferences') return request(url, init)
    if (init?.method === 'POST') {
      const body = JSON.parse(init.body)
      if ('importOnly' in body) return Response.json({}, { status: 400 })
      for (const [key, value] of Object.entries(body.values)) {
        if (value === null) delete values[key]
        else values[key] = value
      }
      onSave(values)
    }
    return Response.json(values)
  }
  await refreshPreferences()
}

import { createInterface } from 'node:readline'

// Node mode is only for Electron bootstrap. Clear it before loading the native
// SDK so launch_app cannot pass it on to Electron targets and suppress their GUI.
delete process.env.ELECTRON_RUN_AS_NODE
const { CuaDriver } = await import('@trycua/cua-driver')

// One driver per turn. Never attach to an existing daemon: it could share a
// different authorization mode, snapshot store or cursor with another client.
const driver = CuaDriver.create({ embedded: true })
const { tools } = JSON.parse(await driver.listToolsJson())
const schemas = new Map(tools.map(t => [t.name, t.inputSchema.properties]))
const allowed = new Set(['check_permissions', 'list_apps', 'list_windows', 'get_window_state', 'get_desktop_state', 'launch_app', 'bring_to_front',
  'click', 'double_click', 'drag', 'scroll', 'type_text', 'press_key', 'hotkey', 'set_value'])

async function invoke({ action, args }) {
  const schema = schemas.get(action)
  if (!allowed.has(action) || !schema) throw new Error(`当前平台不支持 ${action}。`)
  // Never silently drop an unsupported target, modifier or delivery mode.
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema, key)) throw new Error(`当前平台不支持 ${action}.${key}。`)
  }
  const result = await driver.callTool(action, JSON.stringify(args))
  const data = result.structuredJson ? JSON.parse(result.structuredJson) : {}
  const image = result.images.find(i => i.mimeType === 'image/png')?.dataBase64
  return { data, image, failed: result.isError, code: result.errorCode, message: result.isError ? result.text.slice(0, 600) : undefined }
}

try {
  for await (const line of createInterface({ input: process.stdin })) {
    let reply
    try { reply = await invoke(JSON.parse(line)) }
    catch (error) { reply = { error: { message: error.message, code: 'driver_error' } } }
    process.stdout.write(JSON.stringify(reply) + '\n')
  }
} finally {
  await driver.shutdown()
  driver.uniffiDestroy()
}

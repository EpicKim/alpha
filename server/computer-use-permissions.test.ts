import assert from 'node:assert/strict'
import test from 'node:test'
import { computerUseSettingsURL, probeComputerUse, type ComputerUseProbes } from './computer-use-permissions'

const probes = (accessibility: boolean, screenRecording: boolean, postEvents: boolean): ComputerUseProbes => ({
  accessibility: () => accessibility,
  screenRecording: () => screenRecording,
  postEvents: () => postEvents,
})

test('computer use requires every macOS permission to be granted', () => {
  assert.deepEqual(probeComputerUse(probes(true, true, true)),
    { supported: true, accessibility: true, screenRecording: true, postEvents: true, granted: true })
  assert.deepEqual(probeComputerUse(probes(true, false, true)),
    { supported: true, accessibility: true, screenRecording: false, postEvents: true, granted: false })
  assert.deepEqual(probeComputerUse(probes(true, true, false)),
    { supported: true, accessibility: true, screenRecording: true, postEvents: false, granted: false })
})

test('computer use reports unsupported platforms without probing', () => {
  assert.equal(probeComputerUse(null).supported, false)
  assert.equal(probeComputerUse(null).granted, false)
})

test('system settings links open the matching privacy panes', () => {
  assert.equal(computerUseSettingsURL('accessibility'), 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility')
  assert.equal(computerUseSettingsURL('screenRecording'), 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture')
})

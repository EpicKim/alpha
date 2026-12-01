import { spawn } from 'node:child_process'
import koffi from 'koffi'
import type { ComputerUsePermissions, ComputerUseSettingsTarget } from '../shared/file-access'

export type ComputerUseProbes = {
  accessibility(): boolean
  screenRecording(): boolean
  postEvents(): boolean
}

// TCC attributes the grant to the process that asks, which is the Alpha server
// (launched by its terminal or host). Probe the same process the helper runs under.
const settingsURLs: Record<ComputerUseSettingsTarget, string> = {
  accessibility: 'x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility',
  screenRecording: 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture',
}

let probes: ComputerUseProbes | null | undefined
let loadError: string | undefined

function load() {
  if (probes !== undefined) return probes
  if (process.platform !== 'darwin') { probes = null; return probes }
  try {
    const appServices = koffi.load('/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices')
    const coreGraphics = koffi.load('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics')
    const accessibility = appServices.func('bool AXIsProcessTrusted()')
    const screenRecording = coreGraphics.func('bool CGPreflightScreenCaptureAccess()')
    const postEvents = coreGraphics.func('bool CGPreflightPostEventAccess()')
    probes = {
      accessibility: () => Boolean(accessibility()),
      screenRecording: () => Boolean(screenRecording()),
      postEvents: () => Boolean(postEvents()),
    }
  } catch (error) {
    loadError = (error as Error).message
    probes = null
  }
  return probes
}

export function probeComputerUse(probe: ComputerUseProbes | null): ComputerUsePermissions {
  if (!probe) return { supported: false, accessibility: false, screenRecording: false, postEvents: false, granted: false,
    ...(loadError && { error: loadError }) }
  const accessibility = probe.accessibility(), screenRecording = probe.screenRecording(), postEvents = probe.postEvents()
  return { supported: true, accessibility, screenRecording, postEvents, granted: accessibility && screenRecording && postEvents }
}

export function computerUsePermissions(): ComputerUsePermissions {
  return probeComputerUse(load())
}

export function computerUseSettingsURL(target: ComputerUseSettingsTarget) {
  return settingsURLs[target]
}

export function openComputerUseSettings(target: ComputerUseSettingsTarget): Promise<void> {
  if (process.platform !== 'darwin') throw new Error('系统权限设置仅适用于 macOS。')
  return new Promise((resolve, reject) => {
    const child = spawn('/usr/bin/open', [settingsURLs[target]], { stdio: 'ignore' })
    child.once('error', () => reject(new Error('无法打开系统设置。')))
    child.once('close', code => code === 0 ? resolve() : reject(new Error('无法打开系统设置。')))
  })
}

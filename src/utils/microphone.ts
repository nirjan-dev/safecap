import { browser } from 'wxt/browser'

export const MIC_AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
}

export function getMicrophoneErrorMessage(error: unknown): string {
  const name = error && typeof error === 'object' && 'name' in error ? String(error.name) : ''
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'Microphone access was not granted. Check the microphone permission for SafeCap in Chrome’s site settings, and check your operating system’s microphone privacy settings. Then try again.'
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone was found. Connect a microphone and check that your operating system recognizes it, then try again.'
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Chrome could not start your microphone. It may be in use by another app, disconnected, or blocked by your operating system. Check the device and try again.'
    case 'TimeoutError':
      return 'The microphone request is still pending. Check for a Chrome permission prompt and respond to it, then try again. Any late microphone stream will be stopped automatically.'
    case 'OverconstrainedError':
      return 'The microphone does not support the requested audio settings. Check your selected input device in Chrome’s microphone settings.'
    case 'AbortError':
      return 'The microphone request was interrupted. Check your input device and try again.'
    default:
      return error instanceof Error
        ? `Microphone setup failed: ${error.message}`
        : 'Microphone setup failed. Check Chrome’s microphone settings and your input device, then try again.'
  }
}

export async function openMicrophoneSetup(): Promise<void> {
  const url = browser.runtime.getURL('/micsetup.html')
  const tabs = await browser.tabs.query({})
  const existing = tabs.find(tab => tab.url === url && tab.id !== undefined)
  if (existing?.id !== undefined) {
    await browser.tabs.update(existing.id, { active: true })
    if (existing.windowId !== undefined && browser.windows?.update) {
      await browser.windows.update(existing.windowId, { focused: true })
    }
    return
  }
  await browser.tabs.create({ url })
}

export async function getMicrophoneEnabled(): Promise<boolean> {
  const result = await browser.storage.local.get('micEnabled')
  return result.micEnabled === true
}

export async function setMicrophoneEnabled(enabled: boolean): Promise<void> {
  await browser.storage.local.set({ micEnabled: enabled })
}

function acquireMicrophone(audio: boolean | MediaTrackConstraints): Promise<MediaStream> {
  const { promise, resolve, reject } = Promise.withResolvers<MediaStream>()
  let timedOut = false
  const timeout = setTimeout(() => {
    timedOut = true
    reject(new DOMException('Microphone request timed out', 'TimeoutError'))
  }, 10_000)
  try {
    navigator.mediaDevices.getUserMedia({ audio }).then((stream) => {
      clearTimeout(timeout)
      if (timedOut) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      resolve(stream)
    }, (error: unknown) => {
      clearTimeout(timeout)
      reject(error)
    })
  }
  catch (error) {
    clearTimeout(timeout)
    reject(error)
  }
  return promise
}

/** Recording acquisition only; setup deliberately requests plain audio. */
export function requestMicrophoneStream(): Promise<MediaStream> {
  return acquireMicrophone(MIC_AUDIO_CONSTRAINTS)
}

/** Call from a visible button gesture. Probe tracks are stopped before saving. */
export async function grantMicrophoneAccess(): Promise<void> {
  const stream = await acquireMicrophone(true)
  stream.getTracks().forEach(track => track.stop())
  await setMicrophoneEnabled(true)
}

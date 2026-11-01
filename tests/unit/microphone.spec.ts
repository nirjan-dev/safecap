import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { grantMicrophoneAccess, MIC_AUDIO_CONSTRAINTS, openMicrophoneSetup, requestMicrophoneStream } from '@/src/utils/microphone'

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  set: vi.fn(),
  query: vi.fn(),
  update: vi.fn(),
  create: vi.fn(),
  focus: vi.fn(),
}))
vi.mock('wxt/browser', () => ({
  browser: {
    runtime: { getURL: (path: string) => `chrome-extension://safecap${path}` },
    storage: { local: { get: mocks.get, set: mocks.set } },
    tabs: { query: mocks.query, update: mocks.update, create: mocks.create },
    windows: { update: mocks.focus },
  },
}))

const getUserMedia = vi.fn()
function probeStream() {
  const stop = vi.fn()
  return { stop, stream: { getTracks: () => [{ stop }] } as unknown as MediaStream }
}

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia } })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('microphone acquisition', () => {
  it('stops a successful plain-audio probe before persisting success', async () => {
    const { stream, stop } = probeStream()
    getUserMedia.mockResolvedValue(stream)
    mocks.set.mockImplementation(async () => {
      expect(stop).toHaveBeenCalledOnce()
    })
    const result = grantMicrophoneAccess()
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    await result
    expect(mocks.set).toHaveBeenCalledWith({ micEnabled: true })
  })

  it('does not persist success on permission denial', async () => {
    const error = new DOMException('Denied', 'NotAllowedError')
    getUserMedia.mockRejectedValue(error)
    await expect(grantMicrophoneAccess()).rejects.toBe(error)
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('times out a pending probe and stops a stream arriving late without saving', async () => {
    vi.useFakeTimers()
    const delayed = Promise.withResolvers<MediaStream>()
    const { stream, stop } = probeStream()
    getUserMedia.mockReturnValue(delayed.promise)
    const rejected = expect(grantMicrophoneAccess()).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
    delayed.resolve(stream)
    await Promise.resolve()
    expect(stop).toHaveBeenCalledOnce()
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('uses processing constraints for recording and leaves the live stream to its caller', async () => {
    const { stream, stop } = probeStream()
    getUserMedia.mockResolvedValue(stream)
    await expect(requestMicrophoneStream()).resolves.toBe(stream)
    expect(getUserMedia).toHaveBeenCalledWith({ audio: MIC_AUDIO_CONSTRAINTS })
    expect(stop).not.toHaveBeenCalled()
    expect(mocks.set).not.toHaveBeenCalled()
  })

  it('also stops late recording streams after timeout', async () => {
    vi.useFakeTimers()
    const delayed = Promise.withResolvers<MediaStream>()
    const { stream, stop } = probeStream()
    getUserMedia.mockReturnValue(delayed.promise)
    const rejected = expect(requestMicrophoneStream()).rejects.toMatchObject({ name: 'TimeoutError' })
    await vi.advanceTimersByTimeAsync(10_000)
    await rejected
    delayed.resolve(stream)
    await Promise.resolve()
    expect(stop).toHaveBeenCalledOnce()
  })

  it.each(['NotFoundError', 'NotReadableError', 'AbortError'])('preserves %s acquisition failures', async (name) => {
    const error = new DOMException('Device failure', name)
    getUserMedia.mockRejectedValue(error)
    await expect(grantMicrophoneAccess()).rejects.toBe(error)
    expect(mocks.set).not.toHaveBeenCalled()
  })
})

describe('microphone setup tab', () => {
  it('activates the exact existing setup tab and focuses its window', async () => {
    mocks.query.mockResolvedValue([
      { id: 1, windowId: 4, url: 'chrome-extension://other/micsetup.html' },
      { id: 2, windowId: 5, url: 'chrome-extension://safecap/micsetup.html' },
    ])
    await openMicrophoneSetup()
    expect(mocks.update).toHaveBeenCalledWith(2, { active: true })
    expect(mocks.focus).toHaveBeenCalledWith(5, { focused: true })
    expect(mocks.create).not.toHaveBeenCalled()
  })

  it('creates a tab if only a similar URL exists', async () => {
    mocks.query.mockResolvedValue([{ id: 3, url: 'chrome-extension://safecap/micsetup.html?other=1' }])
    await openMicrophoneSetup()
    expect(mocks.create).toHaveBeenCalledWith({ url: 'chrome-extension://safecap/micsetup.html' })
  })
})

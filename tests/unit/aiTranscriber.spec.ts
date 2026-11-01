import { afterEach, describe, expect, it, vi } from 'vitest'
import { checkAvailability, downloadAiModel, generateRecordingInsights, generateRecordingSummary } from '@/src/utils/aiTranscriber'
import { ChromeSummarizerBackend, SUMMARIZER_DEFAULT_OPTIONS } from '@/src/utils/summarizerBackend'

function installApi(availability: Availability = 'downloadable') {
  const api = {
    availability: vi.fn().mockResolvedValue(availability),
    create: vi.fn(),
  }
  vi.stubGlobal('Summarizer', api)
  return api
}

function modelSession() {
  return { destroy: vi.fn(), summarize: vi.fn().mockResolvedValue('A useful summary') }
}

function progressEvent(loaded: number) {
  return new ProgressEvent('downloadprogress', { loaded, total: 1 })
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('chrome AI preparation', () => {
  it('checks availability with the supported English session languages', async () => {
    const api = installApi('downloading')
    await expect(checkAvailability()).resolves.toMatchObject({ available: false, downloadable: true, availability: 'downloading' })
    expect(api.availability).toHaveBeenCalledWith(expect.objectContaining({
      expectedInputLanguages: ['en'],
      expectedContextLanguages: ['en'],
      outputLanguage: 'en',
    }))
  })

  it('explains unsupported browsers and unavailable devices', async () => {
    vi.stubGlobal('Summarizer', undefined)
    // Missing API, not just a missing model.
    Reflect.deleteProperty(globalThis, 'Summarizer')
    await expect(checkAvailability()).resolves.toMatchObject({ available: false, availability: 'unavailable', reason: expect.stringContaining('supported desktop Chrome') })
    installApi('unavailable')
    await expect(checkAvailability()).resolves.toMatchObject({ available: false, reason: expect.stringContaining('free disk space') })
  })

  it('calls create synchronously, reports only real progress, and destroys the session', async () => {
    const api = installApi()
    const deferred = Promise.withResolvers<Pick<Summarizer, 'destroy' | 'summarize'>>()
    const monitor = new EventTarget()
    api.create.mockImplementation((options: SummarizerCreateOptions) => {
      options.monitor?.(monitor as CreateMonitor)
      return deferred.promise
    })
    const progress = vi.fn()
    const result = downloadAiModel(progress)
    expect(api.create).toHaveBeenCalledOnce()
    expect(api.availability).not.toHaveBeenCalled()
    expect(progress).not.toHaveBeenCalled()
    monitor.dispatchEvent(progressEvent(0.42))
    monitor.dispatchEvent(progressEvent(1))
    expect(progress.mock.calls).toEqual([[42], [99]])
    const session = modelSession()
    deferred.resolve(session)
    await result
    expect(progress).toHaveBeenLastCalledWith(100)
    expect(session.destroy).toHaveBeenCalledOnce()
  })

  it('propagates Chrome download rejections without claiming completion', async () => {
    const api = installApi()
    const failure = new Error('User activation is required')
    api.create.mockRejectedValue(failure)
    const progress = vi.fn()
    await expect(downloadAiModel(progress)).rejects.toBe(failure)
    expect(progress).not.toHaveBeenCalled()
  })

  it('stops waiting on abort, suppresses later progress, and cleans up a late session', async () => {
    const api = installApi()
    const deferred = Promise.withResolvers<Pick<Summarizer, 'destroy' | 'summarize'>>()
    const monitor = new EventTarget()
    api.create.mockImplementation((options: SummarizerCreateOptions) => {
      options.monitor?.(monitor as CreateMonitor)
      return deferred.promise
    })
    const controller = new AbortController()
    const progress = vi.fn()
    const result = downloadAiModel(progress, controller.signal)
    controller.abort()
    await expect(result).rejects.toMatchObject({ name: 'AbortError', message: expect.stringContaining('Chrome may continue') })
    monitor.dispatchEvent(progressEvent(0.7))
    const session = modelSession()
    deferred.resolve(session)
    await deferred.promise
    expect(progress).not.toHaveBeenCalled()
    expect(session.destroy).toHaveBeenCalledOnce()
  })

  it('does not create a session for a pre-aborted request', async () => {
    const api = installApi()
    const controller = new AbortController()
    controller.abort()
    await expect(downloadAiModel(undefined, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(api.create).not.toHaveBeenCalled()
  })

  it('cleans up even when a progress callback throws after creation', async () => {
    const api = installApi()
    const session = modelSession()
    api.create.mockResolvedValue(session)
    await expect(downloadAiModel(() => {
      throw new Error('callback failed')
    })).rejects.toThrow('callback failed')
    expect(session.destroy).toHaveBeenCalledOnce()
  })
})

describe('background summaries require explicit model preparation', () => {
  it.each(['downloadable', 'downloading', 'unavailable'] as const)('never creates a model when availability is %s', async (state) => {
    const api = installApi(state)
    const progress = vi.fn()
    await expect(generateRecordingSummary('A saved recording transcript', progress)).resolves.toEqual({ summary: '' })
    await expect(generateRecordingInsights([], 'A saved recording transcript', progress)).resolves.toEqual({ summary: '', chapters: [] })
    expect(api.create).not.toHaveBeenCalled()
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ status: 'unavailable', error: expect.stringContaining('Prepare AI from setup') }))
  })

  it('rechecks each generation configuration before create without starting an unavailable download', async () => {
    const api = installApi('downloadable')
    const backend = new ChromeSummarizerBackend({ type: 'headline', format: 'plain-text', length: 'short' })
    await expect(backend.summarize('A saved transcript')).rejects.toThrow('Prepare AI')
    expect(api.availability).toHaveBeenCalledWith({ ...SUMMARIZER_DEFAULT_OPTIONS, type: 'headline', format: 'plain-text', length: 'short' })
    expect(api.create).not.toHaveBeenCalled()
  })

  it('uses the same English model configuration for preparation, titles, chapters, and summary', async () => {
    const api = installApi('available')
    api.create.mockImplementation(() => Promise.resolve(modelSession()))
    await downloadAiModel()
    const result = await generateRecordingInsights([{ text: 'We agreed to ship Friday.', start: 0, end: 10 }], 'We agreed to ship Friday.')
    expect(result.summary).toBe('A useful summary')
    expect(result.chapters).toHaveLength(1)
    expect(api.create).toHaveBeenCalledTimes(4)
    for (const [options] of api.create.mock.calls) {
      expect(options.preference).toBe('auto')
      expect(options.expectedInputLanguages).toEqual(['en'])
      expect(options.expectedContextLanguages).toEqual(['en'])
      expect(options.outputLanguage).toBe('en')
    }
  })
})

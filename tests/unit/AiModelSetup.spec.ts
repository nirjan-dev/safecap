import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import AiModelSetup from '@/components/AiModelSetup.vue'
import { checkAvailability, downloadAiModel } from '@/src/utils/aiTranscriber'

const mocks = vi.hoisted(() => ({ getPlatformInfo: vi.fn() }))
vi.mock('wxt/browser', () => ({ browser: { runtime: { getPlatformInfo: mocks.getPlatformInfo } } }))
vi.mock('@/src/utils/aiTranscriber', () => ({ checkAvailability: vi.fn(), downloadAiModel: vi.fn() }))

beforeEach(() => {
  mocks.getPlatformInfo.mockReset().mockResolvedValue({ os: 'linux' })
  vi.mocked(checkAvailability).mockReset().mockResolvedValue({ available: false, downloadable: true, availability: 'downloadable' })
  vi.mocked(downloadAiModel).mockReset()
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('local AI model setup', () => {
  it('has no required props and exposes honest unavailable-device instructions', async () => {
    vi.mocked(checkAvailability).mockResolvedValue({ available: false, availability: 'unavailable', reason: 'Not enough free disk space.' })
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    expect(wrapper.text()).toContain('Local AI summaries')
    expect(wrapper.text()).toContain('Unavailable')
    expect(wrapper.text()).toContain('This device can’t run Chrome’s local AI right now.')
    expect(wrapper.text()).toContain('Not enough free disk space.')
    expect(wrapper.text()).toContain('Recording and transcription do not require this model')
    const requirements = wrapper.get('a')
    expect(requirements.attributes('href')).toContain('developer.chrome.com/docs/ai/summarizer-api')
    expect(requirements.attributes('target')).toBe('_blank')
    expect(requirements.attributes('rel')).toContain('noopener')
    expect(wrapper.findAll('button').some(button => button.text() === 'Prepare AI')).toBe(false)
    expect(wrapper.emitted('ready')).toEqual([[false]])
    wrapper.unmount()
  })

  it('shows real progress and errors, and permits a retry', async () => {
    const deferred = Promise.withResolvers<void>()
    vi.mocked(downloadAiModel).mockImplementation((onProgress) => {
      onProgress?.(37)
      return deferred.promise
    })
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    expect(wrapper.text()).toContain('Compatible')
    expect(wrapper.text()).toContain('This device supports local AI.')
    const prepare = wrapper.findAll('button').find(button => button.text() === 'Prepare AI')!
    await prepare.trigger('click')
    expect(downloadAiModel).toHaveBeenCalledOnce()
    expect(wrapper.get('progress').attributes('value')).toBe('37')
    expect(wrapper.emitted('status')?.at(-1)).toEqual([{ phase: 'preparing', progress: 37, stalled: false }])
    expect(wrapper.emitted('ready')).toEqual([[false]])
    deferred.reject(new Error('Chrome needs an unmetered connection'))
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('Chrome needs an unmetered connection')
    expect(wrapper.text()).toContain('Retry download')
    expect(wrapper.emitted('status')?.at(-1)).toEqual([{ phase: 'downloadable', progress: null, stalled: false }])
    wrapper.unmount()
  })

  it('warns after prolonged silence without cancelling preparation and exposes diagnostics', async () => {
    vi.useFakeTimers()
    const deferred = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    vi.mocked(downloadAiModel).mockImplementation((onProgress, abortSignal) => {
      signal = abortSignal
      onProgress?.(37)
      return deferred.promise
    })
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Prepare AI')!.trigger('click')
    await vi.advanceTimersByTimeAsync(90_000)
    expect(wrapper.get('progress').attributes('value')).toBe('37')
    expect(wrapper.findAll('summary').some(summary => summary.text() === 'Troubleshoot')).toBe(true)
    expect(signal?.aborted).toBe(false)
    expect(wrapper.emitted('status')?.at(-1)).toEqual([{ phase: 'preparing', progress: 37, stalled: true }])
    deferred.resolve()
    await flushPromises()
    expect(wrapper.text()).toContain('Ready on this browser')
    wrapper.unmount()
  })

  it('offers Flatpak help on Linux or when platform detection fails, but not on other platforms', async () => {
    for (const [os, expected] of [['linux', true], ['win', false], [null, true]] as const) {
      if (os)
        mocks.getPlatformInfo.mockResolvedValueOnce({ os })
      else
        mocks.getPlatformInfo.mockRejectedValueOnce(new Error('Platform unavailable'))
      const wrapper = mount(AiModelSetup)
      await flushPromises()
      const hasFlatpakHelp = wrapper.findAll('summary').some(summary => summary.text().includes('Flatpak'))
      expect(hasFlatpakHelp).toBe(expected)
      wrapper.unmount()
    }
  })

  it('keeps Flatpak permission removal accessible after the model is ready', async () => {
    vi.mocked(checkAvailability).mockResolvedValue({ available: true, availability: 'available' })
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    const help = wrapper.findAll('summary').find(summary => summary.text() === 'Help & requirements')!
    await help.trigger('click')
    const flatpak = wrapper.findAll('summary').find(summary => summary.text().includes('Flatpak'))!
    await flatpak.trigger('click')
    const removePermission = wrapper.findAll('summary').find(summary => summary.text() === 'Remove the permission')!
    await removePermission.trigger('click')
    expect((removePermission.element.parentElement as HTMLDetailsElement).open).toBe(true)
    wrapper.unmount()
  })

  it('recovers a stuck preparation when Chrome reports the model is ready', async () => {
    let signal: AbortSignal | undefined
    vi.mocked(downloadAiModel).mockImplementation((_onProgress, abortSignal) => {
      signal = abortSignal
      const { promise, reject } = Promise.withResolvers<void>()
      abortSignal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true })
      return promise
    })
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Prepare AI')!.trigger('click')
    vi.mocked(checkAvailability).mockResolvedValue({ available: true, availability: 'available' })
    await wrapper.findAll('button').find(button => button.text() === 'Check readiness')!.trigger('click')
    await flushPromises()
    expect(signal?.aborted).toBe(true)
    expect(wrapper.emitted('ready')?.at(-1)).toEqual([true])
    expect(wrapper.text()).toContain('Ready on this browser')
    expect(wrapper.text()).toContain('Chrome reports the model is ready.')
    wrapper.unmount()
  })

  it('keeps preparation alive across focus checks and aborts waiting on unmount', async () => {
    let signal: AbortSignal | undefined
    const deferred = Promise.withResolvers<void>()
    vi.mocked(downloadAiModel).mockImplementation((_onProgress, abortSignal) => {
      signal = abortSignal
      return deferred.promise
    })
    const onReady = vi.fn()
    const wrapper = mount(AiModelSetup, { props: { onReady } })
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Prepare AI')!.trigger('click')
    const checksBeforeFocus = vi.mocked(checkAvailability).mock.calls.length
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(vi.mocked(checkAvailability).mock.calls.length).toBe(checksBeforeFocus)
    expect(signal?.aborted).toBe(false)
    const readyCallsBeforeUnmount = onReady.mock.calls.slice()
    wrapper.unmount()
    expect(signal?.aborted).toBe(true)
    deferred.resolve()
    await flushPromises()
    expect(onReady.mock.calls).toEqual(readyCallsBeforeUnmount)
  })

  it('rechecks readiness on focus and visible document changes instead of persisting it', async () => {
    const wrapper = mount(AiModelSetup, { props: { compact: true } })
    await flushPromises()
    vi.mocked(checkAvailability).mockResolvedValue({ available: true, availability: 'available' })
    window.dispatchEvent(new Event('focus'))
    await flushPromises()
    expect(wrapper.emitted('ready')).toEqual([[false], [true]])
    vi.mocked(checkAvailability).mockResolvedValue({ available: false, downloadable: true, availability: 'downloadable' })
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    document.dispatchEvent(new Event('visibilitychange'))
    await flushPromises()
    expect(wrapper.emitted('ready')).toEqual([[false], [true], [false]])
    expect(wrapper.text()).toContain('Prepare AI')
    wrapper.unmount()
  })

  it('only marks ready after preparation resolves', async () => {
    const deferred = Promise.withResolvers<void>()
    vi.mocked(downloadAiModel).mockReturnValue(deferred.promise)
    const wrapper = mount(AiModelSetup)
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Prepare AI')!.trigger('click')
    expect(wrapper.get('progress').attributes('value')).toBeUndefined()
    expect(wrapper.emitted('ready')).toEqual([[false]])
    deferred.resolve()
    await flushPromises()
    expect(wrapper.emitted('ready')).toEqual([[false], [true]])
    expect(wrapper.text()).toContain('Ready on this browser')
    wrapper.unmount()
  })
})

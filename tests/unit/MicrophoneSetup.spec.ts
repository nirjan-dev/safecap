import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '@/entrypoints/micsetup/App.vue'

const mocks = vi.hoisted(() => ({ set: vi.fn() }))
vi.mock('wxt/browser', () => ({ browser: { storage: { local: { set: mocks.set } } } }))

const getUserMedia = vi.fn()
const query = vi.fn()
const close = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  query.mockResolvedValue({ state: 'prompt', addEventListener: vi.fn(), removeEventListener: vi.fn() })
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia }, permissions: { query } })
  vi.spyOn(window, 'close').mockImplementation(close)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('microphone setup page', () => {
  it('only queries permission on mount and acquires audio on the visible button gesture', async () => {
    const stop = vi.fn()
    getUserMedia.mockResolvedValue({ getTracks: () => [{ stop }] })
    const wrapper = mount(App)
    await flushPromises()
    expect(query).toHaveBeenCalledWith({ name: 'microphone' })
    expect(getUserMedia).not.toHaveBeenCalled()
    await wrapper.get('button.btn-primary').trigger('click')
    await flushPromises()
    expect(getUserMedia).toHaveBeenCalledWith({ audio: true })
    expect(stop).toHaveBeenCalledOnce()
    expect(mocks.set).toHaveBeenCalledWith({ micEnabled: true })
    expect(wrapper.text()).toContain('Your microphone is ready')
    expect(wrapper.text()).toContain('Return to the SafeCap side panel')
    expect(close).not.toHaveBeenCalled()
    await wrapper.get('button').trigger('click')
    expect(close).toHaveBeenCalledOnce()
    wrapper.unmount()
  })

  it('shows denial guidance and a working retry without saving a denied grant', async () => {
    getUserMedia.mockRejectedValueOnce(new DOMException('Denied', 'NotAllowedError'))
    const wrapper = mount(App)
    await wrapper.get('button.btn-primary').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('site settings')
    expect(mocks.set).not.toHaveBeenCalled()
    expect(wrapper.get('button.btn-primary').text()).toBe('Try again')
    const stop = vi.fn()
    getUserMedia.mockResolvedValueOnce({ getTracks: () => [{ stop }] })
    await wrapper.get('button.btn-primary').trigger('click')
    await flushPromises()
    expect(stop).toHaveBeenCalledOnce()
    expect(wrapper.text()).toContain('Your microphone is ready')
    wrapper.unmount()
  })

  it('reopens setup when permission is revoked and allows a fresh grant', async () => {
    const status = Object.assign(new EventTarget(), { state: 'granted' as PermissionState })
    query.mockResolvedValue(status)
    const stop = vi.fn()
    getUserMedia.mockResolvedValue({ getTracks: () => [{ stop }] })
    const wrapper = mount(App)
    await flushPromises()
    await wrapper.get('button.btn-primary').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('Your microphone is ready')

    status.state = 'denied'
    status.dispatchEvent(new Event('change'))
    await flushPromises()
    expect(wrapper.text()).not.toContain('Your microphone is ready')
    expect(wrapper.text()).toContain('Chrome currently reports microphone access as blocked')
    expect(wrapper.get('button.btn-primary').text()).toBe('Enable microphone')
    expect(getUserMedia).toHaveBeenCalledTimes(1)

    status.state = 'granted'
    status.dispatchEvent(new Event('change'))
    await flushPromises()
    await wrapper.get('button.btn-primary').trigger('click')
    await flushPromises()
    expect(getUserMedia).toHaveBeenCalledTimes(2)
    expect(stop).toHaveBeenCalledTimes(2)
    expect(wrapper.text()).toContain('Your microphone is ready')
    wrapper.unmount()
  })

  it('stops probe tracks that arrive after the page has unmounted', async () => {
    const delayed = Promise.withResolvers<MediaStream>()
    const stop = vi.fn()
    getUserMedia.mockReturnValue(delayed.promise)
    const wrapper = mount(App)
    await wrapper.get('button.btn-primary').trigger('click')
    wrapper.unmount()
    delayed.resolve({ getTracks: () => [{ stop }] } as unknown as MediaStream)
    await flushPromises()
    expect(stop).toHaveBeenCalledOnce()
    expect(close).not.toHaveBeenCalled()
  })
})

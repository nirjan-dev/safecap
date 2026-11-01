import type { RecordingInsights, SummaryProgress } from '../../src/utils/aiTranscriber'
import type { RecordingMetadata } from '../../src/utils/storage'
import type { RecordingTranscript } from '../../src/utils/transcriptStorage'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, onMounted } from 'vue'
import RecordingsApp from '@/entrypoints/recordings/App.vue'

const { generateRecordingInsights, getRecordingWithBlob, recordingsStorage, getTranscript, saveTranscript } = vi.hoisted(() => ({
  generateRecordingInsights: vi.fn<(segments: RecordingTranscript['segments'], text: string, onProgress?: (value: SummaryProgress) => void) => Promise<RecordingInsights>>(),
  getRecordingWithBlob: vi.fn<(id: string) => Promise<(RecordingMetadata & { blob: Blob }) | null>>(),
  recordingsStorage: { getValue: vi.fn<() => Promise<RecordingMetadata[]>>(), setValue: vi.fn() },
  getTranscript: vi.fn<(id: string) => Promise<RecordingTranscript | null>>(),
  saveTranscript: vi.fn<(id: string, transcript: RecordingTranscript) => Promise<void>>(),
}))

vi.mock('../../src/utils/aiTranscriber', () => ({ generateRecordingInsights }))
vi.mock('../../src/utils/storage', () => ({
  recordingsStorage,
  getRecordingWithBlob,
  deleteRecording: vi.fn(),
}))
vi.mock('../../src/utils/transcriptStorage', () => ({
  getTranscript,
  saveTranscript,
  hasTranscriptFile: vi.fn(),
  deleteTranscript: vi.fn(),
}))

// Iconify's runtime fetches icons; keep this behavior suite offline.
vi.mock('@iconify/vue', () => ({ Icon: { name: 'Icon', render: () => null } }))

const metadata = [
  { id: 'a', name: 'First recording', createdAt: 2, duration: 20, size: 100, hasTranscript: true },
  { id: 'b', name: 'Second recording', createdAt: 1, duration: 20, size: 100, hasTranscript: true },
]
function transcript(id: string): RecordingTranscript {
  return { recordingId: id, generatedAt: 10, segments: [{ text: `Transcript ${id}`, start: 0, end: 20 }], summary: '', chapters: [] }
}
const setupStub = defineComponent({
  name: 'AiModelSetup',
  emits: ['ready'],
  setup(_, { emit }) { onMounted(() => emit('ready', true)) },
  template: '<section data-test="ai-setup">Local AI summaries</section>',
})
const panelStub = defineComponent({ name: 'TranscriptPanel', props: ['transcript'], template: '<div data-test="transcript-panel">{{ transcript.recordingId }} {{ transcript.summary }}</div>' })
function renderLibrary() {
  return mount(RecordingsApp, { global: { stubs: { AiModelSetup: setupStub, TranscriptPanel: panelStub } } })
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('browser', { storage: { onChanged: { addListener: vi.fn(), removeListener: vi.fn() } } })
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recording')
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  vi.spyOn(HTMLDialogElement.prototype, 'showModal').mockImplementation(() => {})
  vi.mocked(recordingsStorage.getValue).mockResolvedValue(metadata)
  vi.mocked(getRecordingWithBlob).mockImplementation(async id => ({ ...metadata.find(value => value.id === id)!, blob: new Blob(['video']) }))
  vi.mocked(getTranscript).mockImplementation(async id => transcript(id))
  vi.mocked(saveTranscript).mockResolvedValue(undefined)
  vi.mocked(generateRecordingInsights).mockResolvedValue({ summary: 'Generated summary', chapters: [{ title: 'Chapter', start: 0, end: 20 }] })
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('library AI preparation and generation', () => {
  it('keeps setup visible for an empty library and never generates automatically', async () => {
    vi.mocked(recordingsStorage.getValue).mockResolvedValue([])
    const wrapper = renderLibrary()
    await flushPromises()
    expect(wrapper.find('[data-test="ai-setup"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('No recordings yet')
    expect(wrapper.text()).toContain('side panel')
    expect(wrapper.text()).not.toContain('Record Demo')
    expect(generateRecordingInsights).not.toHaveBeenCalled()
    wrapper.unmount()
  })

  it('generates only on click and persists the selected transcript summary and chapters', async () => {
    const wrapper = renderLibrary()
    await flushPromises()
    await wrapper.findAll('button[title="View Transcript"]')[0].trigger('click')
    await flushPromises()
    expect(generateRecordingInsights).not.toHaveBeenCalled()
    await wrapper.findAll('button').find(button => button.text() === 'Generate summary')!.trigger('click')
    await flushPromises()
    expect(generateRecordingInsights).toHaveBeenCalledWith(transcript('a').segments, 'Transcript a', expect.any(Function))
    expect(saveTranscript).toHaveBeenCalledWith('a', expect.objectContaining({ summary: 'Generated summary', chapters: [{ title: 'Chapter', start: 0, end: 20 }] }))
    expect(wrapper.get('[data-test="transcript-panel"]').text()).toContain('Generated summary')
    wrapper.unmount()
  })

  it('shows actionable generation failure without saving an empty summary', async () => {
    vi.mocked(generateRecordingInsights).mockImplementation(async (_segments, _text, onProgress) => {
      onProgress?.({ status: 'unavailable', progress: 0, error: 'Prepare AI from setup first.' })
      return { summary: '', chapters: [] }
    })
    const wrapper = renderLibrary()
    await flushPromises()
    await wrapper.findAll('button[title="View Transcript"]')[0].trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Generate summary')!.trigger('click')
    await flushPromises()
    expect(saveTranscript).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('Prepare AI from setup first.')
    expect(wrapper.text()).toContain('Retry summary')
    wrapper.unmount()
  })

  it('does not replace a newly selected transcript when another summary finishes', async () => {
    const deferred = Promise.withResolvers<{ summary: string, chapters: [] }>()
    vi.mocked(generateRecordingInsights).mockReturnValue(deferred.promise)
    const wrapper = renderLibrary()
    await flushPromises()
    await wrapper.findAll('button[title="View Transcript"]')[0].trigger('click')
    await flushPromises()
    await wrapper.findAll('button').find(button => button.text() === 'Generate summary')!.trigger('click')
    await wrapper.findAll('button[title="View Transcript"]')[1].trigger('click')
    await flushPromises()
    deferred.resolve({ summary: 'First recording summary', chapters: [] })
    await flushPromises()
    expect(saveTranscript).toHaveBeenCalledWith('a', expect.objectContaining({ summary: 'First recording summary' }))
    expect(wrapper.get('[data-test="transcript-panel"]').text()).toBe('b')
    wrapper.unmount()
  })
})

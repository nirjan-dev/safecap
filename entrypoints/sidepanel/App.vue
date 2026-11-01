<script lang="ts" setup>
import type { SummaryProgress } from '@/src/utils/aiTranscriber'
import type { RecordingTranscript, TranscriptSegment } from '@/src/utils/transcriptStorage'
import { Icon } from '@iconify/vue'
import AiModelSetup from '@/components/AiModelSetup.vue'
import { generateRecordingInsights } from '@/src/utils/aiTranscriber'
import { requestMicrophoneStream as acquireMicrophoneStream, getMicrophoneEnabled, getMicrophoneErrorMessage, openMicrophoneSetup, setMicrophoneEnabled } from '@/src/utils/microphone'
import { renderSummaryToHtml } from '@/src/utils/renderMarkdown'
import { getTranscript, saveTranscript } from '@/src/utils/transcriptStorage'

const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition
const LOG_PREFIX = '[SafeCap sidepanel]'
const SPEECH_RECOGNITION_RESTART_DELAY_MS = 250
const MAX_SPEECH_RECOGNITION_START_FAILURES = 3

type RecordingMode = 'audio' | 'video' | 'both'
type RecordingState = 'idle' | 'recording' | 'paused' | 'processing'
interface ActiveTabInfo { title?: string, url?: string }

const mode = ref<RecordingMode>('both')
const state = ref<RecordingState>('idle')
const duration = ref(0)
const segments = ref<TranscriptSegment[]>([])
const interimTranscript = ref('')
const statusText = ref('')
const hasMic = ref(false)
const micEnabled = ref(false)
const isRequestingMic = ref(false)
const micPermissionState = ref<PermissionState>('prompt')
const micErrorText = ref('')
const currentTabInfo = ref<ActiveTabInfo | null>(null)
const showPreview = ref(false)
const previewUrl = ref<string | null>(null)
const summaryProgress = ref<SummaryProgress>({ status: 'idle', progress: 0 })
const recordingSummary = ref('')
const aiReady = ref(false)
const aiStatus = ref<{ phase: 'checking' | 'ready' | 'preparing' | 'downloadable' | 'unavailable', progress: number | null, stalled: boolean }>({
  phase: 'checking',
  progress: null,
  stalled: false,
})
const aiStatusText = computed(() => {
  const recording = state.value === 'recording' || state.value === 'paused'
  if (aiStatus.value.phase === 'preparing') {
    if (aiStatus.value.stalled) {
      return recording
        ? 'AI preparation needs attention, but recording continues normally. See Troubleshoot in the AI card.'
        : 'AI preparation needs attention. Recording is unaffected; see Troubleshoot in the AI card.'
    }
    const progress = aiStatus.value.progress === null ? '' : ` ${aiStatus.value.progress}%`
    return recording
      ? `AI model preparing${progress}. Recording continues normally.`
      : `AI model preparing${progress}. You can start recording now.`
  }
  if (aiStatus.value.phase === 'ready')
    return recording ? 'AI summaries ready. Recording continues normally.' : 'AI summaries ready. You can start recording.'
  if (aiStatus.value.phase === 'downloadable')
    return recording ? 'AI is optional and not prepared. Recording continues normally.' : 'AI is optional and not prepared. You can start recording now.'
  if (aiStatus.value.phase === 'checking')
    return 'Checking AI availability. Recording works either way.'
  return 'Local AI is unavailable on this device. Recording still works.'
})
const showAiStatusBar = computed(() =>
  state.value === 'recording' || state.value === 'paused',
)
const micSetupOpened = ref(false)
let microphonePermission: PermissionStatus | null = null

const micStatusText = computed(() => {
  if (isRequestingMic.value)
    return 'Opening microphone setup…'
  if (micErrorText.value)
    return micErrorText.value
  if (micEnabled.value)
    return 'Your voice will be included. Turn off anytime before recording.'
  if (micPermissionState.value === 'denied')
    return 'Microphone access is blocked. Open setup for help enabling it.'
  if (micSetupOpened.value)
    return 'Finish setup in the tab we opened, then return here.'
  return 'Add your voice. Chrome will ask for access in a separate tab.'
})

let mediaRecorder: MediaRecorder | null = null
let speechRecognition: any = null
let currentAudioTrack: MediaStreamTrack | null = null
let mixedAudioContext: AudioContext | null = null
let writableStream: FileSystemWritableFileStream | null = null
let rootDir: FileSystemDirectoryHandle | null = null
let recordingsDir: FileSystemDirectoryHandle | null = null
let activeSourceStreams: MediaStream[] = []
let recordingStartTime = 0
let recordingStoppedAt = 0
let pausedDuration = 0
let pauseStartedAt = 0
let currentRecordingId = ''
let durationTimer: number | null = null
let currentBlob: Blob | null = null
let recognitionRestartTimer: number | null = null
let recognitionShouldRun = false
let recognitionStartAttempts = 0
let recognitionStartFailures = 0
let recordingChunkCount = 0
let recordedBytes = 0

function generateId(): string {
  return `rec_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
}

function formatRecordingTimestamp(timestamp: number): string {
  const date = new Date(timestamp || Date.now())
  const pad = (value: number) => value.toString().padStart(2, '0')

  const datePart = [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
  ].join('-')

  return `${datePart} ${pad(date.getHours())}-${pad(date.getMinutes())}`
}

function cleanRecordingTitle(title?: string): string {
  return (title || '')
    .replace(/[\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 90)
}

function isInternalCaptureTitle(title: string): boolean {
  const normalized = title.trim()

  return !normalized
    || /^web-contents-media-stream\b/i.test(normalized)
    || /^[a-f0-9]{16,}$/i.test(normalized)
    || /^screen:\d+(?::\d+)?$/i.test(normalized)
    || /^window:\d+(?::\d+)?$/i.test(normalized)
}

function normalizeTabInfo(tabInfo: ActiveTabInfo | null | undefined): ActiveTabInfo | null {
  const title = cleanRecordingTitle(tabInfo?.title)
  const url = tabInfo?.url

  if (!title && !url) {
    return null
  }

  if (url?.startsWith(browser.runtime.getURL(''))) {
    return null
  }

  return {
    title: title || undefined,
    url,
  }
}

function generateRecordingName(tabTitle?: string): string {
  const title = cleanRecordingTitle(tabTitle) || (mode.value === 'audio' ? 'Audio Recording' : 'Recording')
  return `${title} - ${formatRecordingTimestamp(recordingStartTime)}`
}

function formatDuration(seconds: number): string {
  const mins = Math.floor(seconds / 60)
  const secs = Math.floor(seconds % 60)
  return `${mins}:${secs.toString().padStart(2, '0')}`
}

function logDebug(scope: 'recording' | 'transcription' | 'summary', message: string, data?: unknown) {
  if (data === undefined) {
    console.log(`${LOG_PREFIX} ${scope}: ${message}`)
    return
  }

  console.log(`${LOG_PREFIX} ${scope}: ${message}`, data)
}

function getRecordingElapsedSeconds(): number {
  if (!recordingStartTime) {
    return 0
  }

  const now = recordingStoppedAt || Date.now()
  const activePausedDuration = pauseStartedAt ? now - pauseStartedAt : 0
  return Math.max(0, (now - recordingStartTime - pausedDuration - activePausedDuration) / 1000)
}

function getTrackDebugInfo(track: MediaStreamTrack | null) {
  if (!track) {
    return null
  }

  return {
    id: track.id,
    kind: track.kind,
    label: track.label,
    enabled: track.enabled,
    muted: track.muted,
    readyState: track.readyState,
  }
}

function getStreamDebugInfo(stream: MediaStream) {
  return {
    id: stream.id,
    audioTracks: stream.getAudioTracks().map(track => getTrackDebugInfo(track)),
    videoTracks: stream.getVideoTracks().map(track => getTrackDebugInfo(track)),
  }
}

function stopActiveSourceStreams(reason: string) {
  if (!activeSourceStreams.length) {
    return
  }

  logDebug('recording', 'stopping source streams', {
    reason,
    streamCount: activeSourceStreams.length,
  })

  for (const stream of activeSourceStreams) {
    for (const track of stream.getTracks()) {
      if (track.readyState !== 'ended') {
        track.stop()
      }
    }
  }

  activeSourceStreams = []
}

function closeMixedAudioContext(reason: string) {
  if (!mixedAudioContext) {
    return
  }

  const ctx = mixedAudioContext
  mixedAudioContext = null

  if (ctx.state === 'closed') {
    return
  }

  logDebug('recording', 'closing mixed audio context', {
    reason,
    state: ctx.state,
  })

  void ctx.close().catch((error) => {
    console.warn(`${LOG_PREFIX} recording: failed to close mixed audio context`, error)
  })
}

function resetRecordingOutputState() {
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
    previewUrl.value = null
  }

  showPreview.value = false
  segments.value = []
  interimTranscript.value = ''
  recordingSummary.value = ''
  summaryProgress.value = { status: 'idle', progress: 0 }
  currentBlob = null
}

async function getRecordingsDirectory(): Promise<FileSystemDirectoryHandle> {
  if (recordingsDir) {
    return recordingsDir
  }

  rootDir = await navigator.storage.getDirectory()
  recordingsDir = await rootDir.getDirectoryHandle('recordings', { create: true })
  return recordingsDir
}

async function getTabInfo() {
  currentTabInfo.value = null

  try {
    const backgroundTabInfo = normalizeTabInfo(await browser.runtime.sendMessage({
      type: 'GET_ACTIVE_TAB_INFO',
    }))

    if (backgroundTabInfo) {
      currentTabInfo.value = backgroundTabInfo
      logDebug('recording', 'active tab metadata loaded from background', backgroundTabInfo)
      return
    }
  }
  catch (error) {
    logDebug('recording', 'failed to read active tab metadata from background', error)
  }

  try {
    const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true })
    const tabInfo = normalizeTabInfo({
      title: tab?.title,
      url: tab?.url,
    })

    if (tabInfo) {
      currentTabInfo.value = tabInfo
      logDebug('recording', 'active tab metadata loaded from sidepanel', tabInfo)
    }
  }
  catch (error) {
    logDebug('recording', 'failed to read active tab metadata', error)
  }
}

function getCaptureTitleFromStream(stream: MediaStream): string {
  const label = stream.getVideoTracks()[0]?.label ?? ''
  if (isInternalCaptureTitle(label)) {
    return ''
  }

  const title = label
    .replace(/^(chrome\s+tab|browser|tab|window|screen)\s*[:|-]\s*/i, '')
    .replace(/^(screen|window)\s*\d*\s*[:|-]?\s*/i, '')

  if (isInternalCaptureTitle(title) || /^[a-z]+:\d/i.test(title.trim())) {
    return ''
  }

  return cleanRecordingTitle(title)
}

function updateTabInfoFromCaptureStream(stream: MediaStream) {
  const title = getCaptureTitleFromStream(stream)
  if (!title) {
    return
  }

  const current = currentTabInfo.value
  const shouldKeepUrl = !current?.title || cleanRecordingTitle(current.title) === title

  currentTabInfo.value = {
    title,
    url: shouldKeepUrl ? current?.url : undefined,
  }
}

async function checkMicPermission(): Promise<void> {
  try {
    if (!microphonePermission) {
      microphonePermission = await navigator.permissions.query({ name: 'microphone' as PermissionName })
      microphonePermission.onchange = () => {
        void refreshMicrophoneState()
      }
    }
    micPermissionState.value = microphonePermission.state
    if (microphonePermission.state !== 'granted') {
      micEnabled.value = false
      if (microphonePermission.state === 'denied')
        await setMicrophoneEnabled(false)
    }
  }
  catch (error) {
    logDebug('recording', 'microphone permission query failed', error)
  }
}

async function refreshMicrophoneState(): Promise<void> {
  try {
    micEnabled.value = await getMicrophoneEnabled()
    await checkMicPermission()
    if (micEnabled.value) {
      micErrorText.value = ''
      micSetupOpened.value = false
    }
  }
  catch (error) {
    micErrorText.value = `Could not restore microphone settings: ${error}`
  }
}

function handleMicrophoneStorageChange(changes: Record<string, { newValue?: unknown }>, area: string): void {
  if (area === 'local' && 'micEnabled' in changes) {
    void refreshMicrophoneState()
  }
}

function handleVisibilityChange(): void {
  if (document.visibilityState === 'visible')
    void refreshMicrophoneState()
}

async function requestMicrophoneStream(reason: string): Promise<MediaStream | null> {
  hasMic.value = false

  try {
    logDebug('recording', 'requesting microphone stream', { reason })

    const stream = await acquireMicrophoneStream()

    hasMic.value = true
    micPermissionState.value = 'granted'
    micErrorText.value = ''

    logDebug('recording', 'microphone stream acquired', getStreamDebugInfo(stream))

    return stream
  }
  catch (error) {
    micEnabled.value = false
    micErrorText.value = getMicrophoneErrorMessage(error)
    await setMicrophoneEnabled(false)
    await checkMicPermission()
    console.log('Mic getUserMedia failed:', error)
    logDebug('recording', 'microphone stream unavailable', {
      reason,
      error,
      permissionState: micPermissionState.value,
    })
    return null
  }
}

async function enableMicrophone(): Promise<void> {
  if (isRequestingMic.value)
    return

  isRequestingMic.value = true
  micErrorText.value = ''
  statusText.value = ''
  try {
    if (micPermissionState.value === 'granted') {
      const stream = await requestMicrophoneStream('manual enable')
      if (!stream)
        return
      stream.getTracks().forEach(track => track.stop())
      await setMicrophoneEnabled(true)
      micEnabled.value = true
    }
    else {
      await openMicrophoneSetup()
      micSetupOpened.value = true
    }
  }
  catch (error) {
    micErrorText.value = `Could not enable microphone: ${error}`
  }
  finally {
    isRequestingMic.value = false
  }
}

async function disableMicrophone(): Promise<void> {
  try {
    await setMicrophoneEnabled(false)
    micEnabled.value = false
    hasMic.value = false
    micErrorText.value = ''
  }
  catch (error) {
    micErrorText.value = `Could not save microphone setting: ${error}`
  }
}

async function toggleMicrophone() {
  if (micEnabled.value) {
    await disableMicrophone()
    return
  }

  await enableMicrophone()
}

async function maybeGetMicStream(): Promise<MediaStream | null> {
  if (!micEnabled.value) {
    hasMic.value = false
    logDebug('recording', 'microphone stream skipped because mic is disabled', {
      permissionState: micPermissionState.value,
    })
    return null
  }

  return requestMicrophoneStream('recording')
}

function mixAudio(tabStream: MediaStream, micStream: MediaStream | null): MediaStream {
  const tabAudio = tabStream.getAudioTracks()[0]
  const micTrack = micStream?.getAudioTracks()[0] ?? null

  if (!tabAudio && !micTrack) {
    logDebug('recording', 'no audio tracks available to mix', {
      tabStream: getStreamDebugInfo(tabStream),
      hasMicStream: Boolean(micStream),
    })

    return tabStream
  }

  closeMixedAudioContext('replacing audio mix')

  mixedAudioContext = new AudioContext()
  const ctx = mixedAudioContext
  const dst = ctx.createMediaStreamDestination()

  if (tabAudio) {
    const tabSource = ctx.createMediaStreamSource(new MediaStream([tabAudio]))
    tabSource.connect(dst)
  }

  if (micTrack) {
    ctx.createMediaStreamSource(new MediaStream([micTrack])).connect(dst)
  }

  const mixedStream = new MediaStream([
    ...tabStream.getVideoTracks(),
    ...dst.stream.getAudioTracks(),
  ])

  logDebug('recording', 'audio streams mixed', {
    audioContextState: ctx.state,
    tabAudio: getTrackDebugInfo(tabAudio ?? null),
    micAudio: getTrackDebugInfo(micTrack),
    mixedStream: getStreamDebugInfo(mixedStream),
  })

  return mixedStream
}

function getMixedAudioTrack(stream: MediaStream): MediaStreamTrack | null {
  return stream.getAudioTracks()[0] ?? null
}

function clearSpeechRecognitionRestartTimer() {
  if (recognitionRestartTimer === null) {
    return
  }

  clearTimeout(recognitionRestartTimer)
  recognitionRestartTimer = null
}

function getLiveRecognitionAudioTrack(): MediaStreamTrack | undefined {
  if (!currentAudioTrack) {
    return undefined
  }

  if (currentAudioTrack.readyState !== 'live') {
    logDebug('transcription', 'audio track is no longer live', getTrackDebugInfo(currentAudioTrack))
    return undefined
  }

  return currentAudioTrack
}

function scheduleSpeechRecognitionRestart(reason: string) {
  if (!recognitionShouldRun || state.value !== 'recording') {
    logDebug('transcription', 'restart skipped', {
      reason,
      recognitionShouldRun,
      state: state.value,
    })
    return
  }

  if (recognitionRestartTimer !== null) {
    logDebug('transcription', 'restart already scheduled', { reason })
    return
  }

  recognitionRestartTimer = window.setTimeout(() => {
    recognitionRestartTimer = null
    startSpeechRecognition(reason)
  }, SPEECH_RECOGNITION_RESTART_DELAY_MS)

  logDebug('transcription', 'restart scheduled', {
    reason,
    delayMs: SPEECH_RECOGNITION_RESTART_DELAY_MS,
  })
}

function startSpeechRecognition(reason: string) {
  if (!speechRecognition || !recognitionShouldRun) {
    logDebug('transcription', 'start skipped', {
      reason,
      hasRecognition: Boolean(speechRecognition),
      recognitionShouldRun,
    })
    return
  }

  const audioTrack = getLiveRecognitionAudioTrack()
  if (!audioTrack) {
    recognitionShouldRun = false
    statusText.value = 'Transcription stopped: no live audio track'
    logDebug('transcription', 'start aborted because no live audio track is available', { reason })
    return
  }

  try {
    recognitionStartAttempts += 1
    logDebug('transcription', 'starting speech recognition', {
      reason,
      attempt: recognitionStartAttempts,
      audioTrack: getTrackDebugInfo(audioTrack),
    })

    speechRecognition.start(audioTrack)
    recognitionStartFailures = 0
  }
  catch (error) {
    recognitionStartFailures += 1
    console.warn(`${LOG_PREFIX} transcription: failed to start speech recognition`, {
      reason,
      failureCount: recognitionStartFailures,
      error,
    })

    if (recognitionStartFailures <= MAX_SPEECH_RECOGNITION_START_FAILURES) {
      scheduleSpeechRecognitionRestart(`start failed: ${reason}`)
      return
    }

    recognitionShouldRun = false
    statusText.value = 'Transcription stopped: speech recognition failed to restart'
  }
}

function stopSpeechRecognition(reason: string, clearInstance = false) {
  recognitionShouldRun = false
  clearSpeechRecognitionRestartTimer()

  if (!speechRecognition) {
    currentAudioTrack = null
    logDebug('transcription', 'stop skipped because no recognizer exists', { reason })
    return
  }

  const recognition = speechRecognition

  if (clearInstance) {
    speechRecognition = null
    currentAudioTrack = null
  }

  try {
    logDebug('transcription', 'stopping speech recognition', {
      reason,
      clearInstance,
    })
    recognition.stop()
  }
  catch (error) {
    console.warn(`${LOG_PREFIX} transcription: failed to stop speech recognition`, {
      reason,
      error,
    })
  }
}

function flushInterimTranscript(reason: string) {
  const text = interimTranscript.value.trim()
  if (!text) {
    return
  }

  const endTime = getRecordingElapsedSeconds()
  const previousEnd = segments.value[segments.value.length - 1]?.end ?? 0
  segments.value.push({
    text,
    start: previousEnd,
    end: Math.max(endTime, previousEnd),
  })
  interimTranscript.value = ''

  logDebug('transcription', 'flushed interim transcript', {
    reason,
    textLength: text.length,
    wordCount: text.split(/\s+/).filter(Boolean).length,
    endTime,
    totalSegments: segments.value.length,
  })
}

function initSpeechRecognition(audioTrack: MediaStreamTrack | null) {
  if (!SpeechRecognition) {
    statusText.value = 'Speech recognition not supported'
    logDebug('transcription', 'speech recognition API not supported')
    return
  }

  if (!audioTrack) {
    statusText.value = 'Transcription unavailable: no audio track'
    logDebug('transcription', 'initialization skipped because no audio track was provided')
    return
  }

  stopSpeechRecognition('reinitializing recognizer', true)

  currentAudioTrack = audioTrack
  recognitionShouldRun = true
  recognitionStartAttempts = 0
  recognitionStartFailures = 0
  speechRecognition = new SpeechRecognition()
  speechRecognition.continuous = true
  speechRecognition.interimResults = true
  speechRecognition.lang = 'en-US'

  logDebug('transcription', 'speech recognition initialized', {
    audioTrack: getTrackDebugInfo(audioTrack),
    continuous: speechRecognition.continuous,
    interimResults: speechRecognition.interimResults,
    lang: speechRecognition.lang,
  })

  speechRecognition.onresult = (event: any) => {
    let interimText = ''

    for (let i = event.resultIndex; i < event.results.length; i++) {
      const result = event.results[i]
      const text = result[0]?.transcript?.trim() ?? ''
      if (!text) {
        continue
      }

      if (result.isFinal) {
        const endTime = getRecordingElapsedSeconds()
        const previousEnd = segments.value[segments.value.length - 1]?.end ?? 0
        segments.value.push({
          text,
          start: previousEnd,
          end: Math.max(endTime, previousEnd),
        })
        interimTranscript.value = ''

        logDebug('transcription', 'final result received', {
          resultIndex: i,
          textLength: text.length,
          wordCount: text.split(/\s+/).filter(Boolean).length,
          start: previousEnd,
          end: endTime,
          totalSegments: segments.value.length,
        })
      }
      else {
        interimText = interimText ? `${interimText} ${text}` : text
      }
    }

    if (interimText) {
      interimTranscript.value = interimText
      console.debug(`${LOG_PREFIX} transcription: interim result`, {
        textLength: interimText.length,
        wordCount: interimText.split(/\s+/).filter(Boolean).length,
      })
    }
  }

  speechRecognition.onerror = (event: any) => {
    console.error(`${LOG_PREFIX} transcription: speech recognition error`, {
      error: event.error,
      message: event.message,
      state: state.value,
      audioTrack: getTrackDebugInfo(currentAudioTrack),
    })

    switch (event.error) {
      case 'no-speech':
        statusText.value = 'No speech detected'
        break
      case 'audio-capture':
        statusText.value = 'No audio capture device'
        recognitionShouldRun = false
        break
      case 'not-allowed':
        statusText.value = 'Microphone permission denied'
        recognitionShouldRun = false
        break
      case 'service-not-allowed':
        statusText.value = 'Speech recognition service not allowed'
        recognitionShouldRun = false
        break
      case 'network':
        statusText.value = 'Network error in speech recognition'
        break
      default:
        statusText.value = `Speech error: ${event.error}`
    }
  }

  speechRecognition.onend = () => {
    logDebug('transcription', 'speech recognition ended', {
      state: state.value,
      recognitionShouldRun,
      audioTrack: getTrackDebugInfo(currentAudioTrack),
    })

    if (recognitionShouldRun && state.value === 'recording') {
      scheduleSpeechRecognitionRestart('recognition ended')
    }
  }

  startSpeechRecognition('initial start')
}

async function startRecording() {
  if ((mode.value === 'audio' && !micEnabled.value) || (mode.value !== 'video' && micEnabled.value && micPermissionState.value !== 'granted')) {
    await enableMicrophone()
    return
  }

  try {
    logDebug('recording', 'start requested', { mode: mode.value })

    stopSpeechRecognition('starting new recording', true)
    stopActiveSourceStreams('starting new recording')
    closeMixedAudioContext('starting new recording')
    resetRecordingOutputState()
    statusText.value = ''
    activeSourceStreams = []
    recordingChunkCount = 0
    recordedBytes = 0

    currentTabInfo.value = null
    await getTabInfo()

    let stream: MediaStream
    let mimeType: string

    if (mode.value === 'both') {
      const displayStream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          displaySurface: 'browser',
        },
        audio: {},
        systemAudio: 'include',
      } as any)

      activeSourceStreams.push(displayStream)
      updateTabInfoFromCaptureStream(displayStream)
      logDebug('recording', 'display stream acquired', getStreamDebugInfo(displayStream))

      const displayVideoTrack = displayStream.getVideoTracks()[0]
      if (displayVideoTrack) {
        displayVideoTrack.onended = () => {
          logDebug('recording', 'display video track ended')
          stopRecording()
        }
      }

      const shouldUseMic = micEnabled.value
      const micStream = await maybeGetMicStream()
      if (micStream) {
        activeSourceStreams.push(micStream)
      }
      else if (shouldUseMic) {
        statusText.value = micErrorText.value || 'Mic unavailable. Recording tab audio only.'
      }
      else {
        statusText.value = 'Mic off. Recording tab audio only.'
      }

      stream = micStream ? mixAudio(displayStream, micStream) : displayStream

      if (!micStream && !stream.getAudioTracks().length) {
        logDebug('recording', 'recording stream has no audio track')
      }

      mimeType = 'video/webm;codecs=vp9'
    }
    else if (mode.value === 'video') {
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: {
          displaySurface: 'browser',
        },
        audio: {},
        systemAudio: 'include',
      } as any)

      activeSourceStreams.push(stream)
      updateTabInfoFromCaptureStream(stream)
      logDebug('recording', 'display stream acquired', getStreamDebugInfo(stream))

      const displayVideoTrack = stream.getVideoTracks()[0]
      if (displayVideoTrack) {
        displayVideoTrack.onended = () => {
          logDebug('recording', 'display video track ended')
          stopRecording()
        }
      }

      mimeType = 'video/webm;codecs=vp9'
    }
    else {
      const micStream = await requestMicrophoneStream('audio recording')
      if (!micStream) {
        throw new Error(micErrorText.value || 'Microphone unavailable')
      }

      stream = micStream
      activeSourceStreams.push(stream)
      hasMic.value = true
      micEnabled.value = true
      logDebug('recording', 'audio stream acquired', getStreamDebugInfo(stream))

      mimeType = 'audio/webm;codecs=opus'
    }

    currentRecordingId = generateId()
    recordingStartTime = Date.now()
    recordingStoppedAt = 0
    pausedDuration = 0
    pauseStartedAt = 0

    const dir = await getRecordingsDirectory()
    const fileName = `${currentRecordingId}.webm`
    const fileHandle = await dir.getFileHandle(fileName, { create: true })
    writableStream = await fileHandle.createWritable()

    mediaRecorder = new MediaRecorder(stream, { mimeType })

    logDebug('recording', 'media recorder created', {
      recordingId: currentRecordingId,
      mimeType,
      recorderMimeType: mediaRecorder.mimeType,
      stream: getStreamDebugInfo(stream),
    })

    mediaRecorder.ondataavailable = async (e) => {
      if (e.data.size > 0 && writableStream) {
        recordingChunkCount += 1
        recordedBytes += e.data.size
        await writableStream.write(e.data)

        if (recordingChunkCount <= 3 || recordingChunkCount % 30 === 0) {
          logDebug('recording', 'chunk written', {
            chunkCount: recordingChunkCount,
            chunkBytes: e.data.size,
            recordedBytes,
          })
        }
      }
    }

    mediaRecorder.onstop = async () => {
      logDebug('recording', 'media recorder stopped', {
        recordingId: currentRecordingId,
        chunkCount: recordingChunkCount,
        recordedBytes,
      })

      if (writableStream) {
        await writableStream.close()
        writableStream = null
      }

      closeMixedAudioContext('media recorder stopped')

      state.value = 'processing'
      statusText.value = 'Processing...'

      await saveRecording()
    }

    mediaRecorder.start(1000)
    state.value = 'recording'
    duration.value = 0
    startDurationTimer()

    logDebug('recording', 'recording started', {
      recordingId: currentRecordingId,
      mode: mode.value,
      mimeType,
    })

    if (mode.value !== 'video') {
      initSpeechRecognition(getMixedAudioTrack(stream))
    }
  }
  catch (error) {
    console.error('Failed to start recording:', error)
    logDebug('recording', 'failed to start recording', error)
    statusText.value = `Failed to start: ${error}`
    stopSpeechRecognition('recording start failed', true)
    stopActiveSourceStreams('recording start failed')
    closeMixedAudioContext('recording start failed')
  }
}

function startDurationTimer() {
  durationTimer = window.setInterval(() => {
    if (state.value === 'recording') {
      duration.value = Math.floor(getRecordingElapsedSeconds())
    }
  }, 1000)
}

function stopDurationTimer() {
  if (durationTimer) {
    clearInterval(durationTimer)
    durationTimer = null
  }
}

function pauseRecording() {
  if (mediaRecorder && state.value === 'recording') {
    logDebug('recording', 'pause requested', {
      recorderState: mediaRecorder.state,
      elapsedSeconds: getRecordingElapsedSeconds(),
    })

    mediaRecorder.pause()
    state.value = 'paused'
    pauseStartedAt = Date.now()
    stopSpeechRecognition('recording paused')
  }
}

function resumeRecording() {
  if (mediaRecorder && state.value === 'paused') {
    logDebug('recording', 'resume requested', {
      recorderState: mediaRecorder.state,
      elapsedSeconds: getRecordingElapsedSeconds(),
    })

    mediaRecorder.resume()
    state.value = 'recording'
    if (pauseStartedAt) {
      pausedDuration += Date.now() - pauseStartedAt
      pauseStartedAt = 0
    }

    if (speechRecognition && currentAudioTrack) {
      recognitionShouldRun = true
      startSpeechRecognition('recording resumed')
    }
  }
}

function stopRecording() {
  logDebug('recording', 'stop requested', {
    hasRecorder: Boolean(mediaRecorder),
    recorderState: mediaRecorder?.state,
    elapsedSeconds: getRecordingElapsedSeconds(),
    chunkCount: recordingChunkCount,
    recordedBytes,
  })

  if (!recordingStoppedAt) {
    recordingStoppedAt = Date.now()
  }

  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    const recorder = mediaRecorder
    mediaRecorder = null

    stopSpeechRecognition('recording stopped', true)

    try {
      recorder.stop()
    }
    catch (error) {
      console.warn(`${LOG_PREFIX} recording: failed to stop media recorder`, error)
    }

    recorder.stream.getTracks().forEach(track => track.stop())
    stopActiveSourceStreams('recording stopped')
  }
  else {
    stopSpeechRecognition('recording stopped without active recorder', true)
    stopActiveSourceStreams('recording stopped without active recorder')
    closeMixedAudioContext('recording stopped without active recorder')
  }

  state.value = 'processing'
  statusText.value = 'Processing...'
  stopDurationTimer()
}

async function saveRecording() {
  const name = generateRecordingName(currentTabInfo.value?.title)
  const recordingDuration = getRecordingElapsedSeconds()

  try {
    flushInterimTranscript('saving recording')

    const dir = await getRecordingsDirectory()
    const fileHandle = await dir.getFileHandle(`${currentRecordingId}.webm`)
    const file = await fileHandle.getFile()
    const size = file.size
    currentBlob = file

    statusText.value = 'Processing...'

    const transcriptSegments = segments.value.map(segment => ({ ...segment }))
    const transcriptText = transcriptSegments.map(s => s.text).join(' ')

    logDebug('recording', 'saving recording metadata', {
      recordingId: currentRecordingId,
      name,
      duration: recordingDuration,
      size,
      transcriptSegments: transcriptSegments.length,
      transcriptCharacters: transcriptText.length,
      tabTitle: currentTabInfo.value?.title,
    })

    const fullTranscript: RecordingTranscript = {
      recordingId: currentRecordingId,
      generatedAt: Date.now(),
      segments: transcriptSegments,
      summary: '',
      chapters: [],
    }

    await saveTranscript(currentRecordingId, fullTranscript)

    logDebug('transcription', 'transcript saved', {
      recordingId: currentRecordingId,
      segmentCount: fullTranscript.segments.length,
      transcriptCharacters: transcriptText.length,
    })

    const hasAiContent = transcriptText.trim().length > 0

    const metadata = {
      id: currentRecordingId,
      name,
      createdAt: recordingStartTime,
      duration: recordingDuration,
      size,
      tabTitle: currentTabInfo.value?.title,
      tabUrl: currentTabInfo.value?.url,
      hasTranscript: hasAiContent,
    }

    await browser.runtime.sendMessage({
      type: 'SAVE_RECORDING',
      recording: metadata,
    })

    logDebug('recording', 'recording metadata sent to background', metadata)

    statusText.value = hasAiContent ? 'Recording saved!' : 'Recording saved!'
    previewUrl.value = URL.createObjectURL(currentBlob)
    showPreview.value = true
    state.value = 'idle'

    if (transcriptText.trim()) {
      logDebug('summary', 'starting background summary generation', {
        recordingId: currentRecordingId,
        transcriptCharacters: transcriptText.length,
      })
      generateSummaryInBackground(transcriptText, currentRecordingId, transcriptSegments)
    }
    else {
      logDebug('summary', 'summary skipped because transcript is empty', {
        recordingId: currentRecordingId,
      })
    }
  }
  catch (error) {
    console.error('Failed to save recording:', error)
    logDebug('recording', 'failed to save recording', error)
    statusText.value = `Failed to save: ${error}`
    state.value = 'idle'
  }
}

async function generateSummaryInBackground(
  transcriptText: string,
  recordingId: string,
  transcriptSegments: TranscriptSegment[],
) {
  summaryProgress.value = { status: 'checking', progress: 0 }

  logDebug('summary', 'checking summarizer availability', {
    recordingId,
    transcriptCharacters: transcriptText.length,
  })

  try {
    // Preparation is an explicit user action, never a surprise download after saving.

    const { summary, chapters } = await generateRecordingInsights(transcriptSegments, transcriptText, (p) => {
      if (recordingId !== currentRecordingId)
        return
      summaryProgress.value = p
      logDebug('summary', 'summary progress update', {
        recordingId,
        status: p.status,
        progress: p.progress,
        message: p.message,
        error: p.error,
      })

      if (p.status === 'summarizing') {
        statusText.value = p.message || 'Generating summary...'
      }
      else if (p.status === 'unavailable') {
        statusText.value = 'Recording saved. AI summary not generated.'
      }
      else if (p.status === 'ready') {
        statusText.value = 'Recording saved with summary!'
      }
    })

    if (!summary.trim())
      return

    if (recordingId === currentRecordingId)
      recordingSummary.value = summary
    logDebug('summary', 'summary generated', {
      recordingId,
      summaryCharacters: summary.length,
      chapterCount: chapters.length,
    })

    const existingTranscript = await getTranscript(recordingId)
    if (existingTranscript && !existingTranscript.summary) {
      existingTranscript.summary = summary
      existingTranscript.chapters = chapters
      await saveTranscript(recordingId, existingTranscript)
      logDebug('summary', 'summary and chapters saved to transcript', {
        recordingId,
        chapterCount: chapters.length,
      })
    }
    else {
      logDebug('summary', 'transcript missing or already has a summary; leaving it unchanged', { recordingId })
    }
  }
  catch (e) {
    console.error('Failed to generate summary:', e)
    logDebug('summary', 'failed to generate summary', {
      recordingId,
      error: e,
    })
    if (recordingId === currentRecordingId)
      summaryProgress.value = { status: 'unavailable', progress: 0, error: String(e) }
  }
}

async function retrySummary(): Promise<void> {
  const recordingId = currentRecordingId
  try {
    const transcript = await getTranscript(recordingId)
    if (transcript && recordingId === currentRecordingId)
      await generateSummaryInBackground(transcript.segments.map(segment => segment.text).join(' '), recordingId, transcript.segments)
  }
  catch (error) {
    if (recordingId === currentRecordingId)
      summaryProgress.value = { status: 'unavailable', progress: 0, error: String(error) }
  }
}

function openRecordings(recordingId?: string) {
  const url = new URL(browser.runtime.getURL('/recordings.html'))

  if (recordingId) {
    url.searchParams.set('recordingId', recordingId)
  }

  browser.tabs.create({ url: url.toString() })
}

onMounted(() => {
  getTabInfo()
  void refreshMicrophoneState()
  browser.storage.onChanged.addListener(handleMicrophoneStorageChange)
  window.addEventListener('focus', refreshMicrophoneState)
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

onUnmounted(() => {
  browser.storage.onChanged.removeListener(handleMicrophoneStorageChange)
  window.removeEventListener('focus', refreshMicrophoneState)
  document.removeEventListener('visibilitychange', handleVisibilityChange)
  if (microphonePermission)
    microphonePermission.onchange = null
  logDebug('recording', 'sidepanel unmounted; cleaning up active resources')
  stopDurationTimer()
  stopSpeechRecognition('sidepanel unmounted', true)
  if (mediaRecorder && mediaRecorder.state !== 'inactive') {
    mediaRecorder.stop()
    mediaRecorder.stream.getTracks().forEach(track => track.stop())
  }
  stopActiveSourceStreams('sidepanel unmounted')
  closeMixedAudioContext('sidepanel unmounted')
  if (writableStream) {
    void writableStream.close()
  }
  if (previewUrl.value) {
    URL.revokeObjectURL(previewUrl.value)
  }
})
</script>

<template>
  <main class="studio bg-base-200">
    <header class="studio-header">
      <a class="brand" href="https://safecap.nirjan.net/" target="_blank" rel="noopener noreferrer" aria-label="SafeCap website">
        <img src="/icon.svg" alt="" class="w-8 h-8">
        <span>SafeCap<span class="brand-caption">Your browser recording studio</span></span>
      </a>
      <button class="btn btn-ghost btn-sm library-button" aria-label="Open recordings library" @click="openRecordings()">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10H3Z" /></svg>
        Library
      </button>
    </header>

    <div v-if="state === 'recording' || state === 'paused'" class="flex items-center gap-2 my-2 justify-center" role="status">
      <span class="w-2 h-2 bg-error rounded-full" />
      <span class="badge badge-error badge-sm">{{ state === 'paused' ? 'Paused' : 'Recording' }}</span>
    </div>

    <div v-if="showAiStatusBar" class="ai-status" role="status" aria-live="polite">
      <span class="ai-status-dot" :class="{ 'is-busy': aiStatus.phase === 'preparing' && !aiStatus.stalled, 'is-ready': aiStatus.phase === 'ready', 'is-warning': aiStatus.stalled }" aria-hidden="true" />
      <div class="ai-status-body">
        <span class="ai-status-text">{{ aiStatusText }}</span>
        <progress
          v-if="aiStatus.phase === 'preparing'"
          class="progress progress-primary ai-status-progress"
          :value="aiStatus.progress ?? undefined"
          max="100"
          aria-label="AI model preparation progress"
        />
      </div>
    </div>

    <section v-if="state === 'idle' && !showPreview" class="recording-setup" aria-labelledby="recording-heading">
      <div class="studio-intro">
        <h1 id="recording-heading">
          Ready to record.
        </h1>
      </div>
      <fieldset class="capture-fieldset">
        <legend class="section-label">
          What would you like to record?
        </legend>
        <div class="capture-options">
          <button type="button" class="capture-option" :class="{ selected: mode === 'both' }" :aria-pressed="mode === 'both'" @click="mode = 'both'">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="3" width="18" height="13" rx="2" /><path d="M8 21h8m-4-5v5m-4-11h2l2-3 2 6 2-3" /></svg>
            <span>Screen + audio</span>
          </button>
          <button type="button" class="capture-option" :class="{ selected: mode === 'video' }" :aria-pressed="mode === 'video'" @click="mode = 'video'">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="3" y="3" width="18" height="13" rx="2" /><path d="M8 21h8m-4-5v5" /></svg>
            <span>Screen</span>
          </button>
          <button type="button" class="capture-option" :class="{ selected: mode === 'audio' }" :aria-pressed="mode === 'audio'" @click="mode = 'audio'">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-4 0h8" /></svg>
            <span>Microphone</span>
          </button>
        </div>
        <p class="capture-description">
          {{ mode === 'audio' ? 'Voice recording with a live transcript. Microphone access required.' : mode === 'video' ? 'Screen video and shared tab audio, without a live transcript.' : 'Screen, shared tab audio, and your voice when the microphone is on.' }}
        </p>
      </fieldset>

      <div class="section-heading">
        <h2 class="section-label">
          Make it yours
        </h2>
        <span class="text-xs text-base-content/60">One-time setup · optional</span>
      </div>
      <section v-if="mode !== 'video'" class="mic-card" aria-labelledby="microphone-heading">
        <div class="mic-card-heading">
          <span class="setup-icon" :class="{ 'text-success': micEnabled }">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><rect x="9" y="2" width="6" height="12" rx="3" /><path d="M5 10v2a7 7 0 0 0 14 0v-2m-7 9v3m-4 0h8" /></svg>
          </span>
          <h3 id="microphone-heading">
            Microphone
          </h3>
          <span class="setup-badge" :class="{ 'text-success': micEnabled, 'text-warning': micPermissionState === 'denied' }">{{ micEnabled ? 'On' : micPermissionState === 'denied' ? 'Blocked' : 'Off' }}</span>
        </div>
        <p class="setup-description" :class="{ 'text-error': micErrorText }" :role="micErrorText ? 'alert' : 'status'">
          {{ micStatusText }}
        </p>
        <button class="btn btn-sm" :class="micEnabled ? 'btn-ghost' : 'btn-outline'" :disabled="isRequestingMic" :aria-busy="isRequestingMic" @click="toggleMicrophone">
          <span v-if="isRequestingMic" class="loading loading-spinner loading-xs" />
          {{ isRequestingMic ? 'Opening setup…' : micEnabled ? 'Turn microphone off' : micSetupOpened ? 'Return to mic setup' : 'Enable microphone' }}
          <span v-if="!micEnabled" aria-hidden="true">↗</span>
        </button>
      </section>
    </section>

    <!-- Keep setup mounted during recording so an optional model download can finish. -->
    <AiModelSetup
      v-show="state === 'idle' && (!showPreview || aiStatus.phase === 'preparing' || summaryProgress.status === 'unavailable')"
      compact
      @ready="aiReady = $event"
      @status="aiStatus = $event"
    />

    <div v-if="state === 'idle' && !showPreview" class="recording-action">
      <p v-if="statusText" role="status" class="text-sm text-warning">
        {{ statusText }}
      </p>
      <button class="btn btn-primary start-button" :disabled="isRequestingMic" @click="startRecording">
        <span class="record-dot" aria-hidden="true" />
        {{ mode === 'audio' && !micEnabled ? 'Set up microphone' : 'Start recording' }}
      </button>
      <p class="action-caption">
        {{ mode === 'audio' ? 'Records your microphone only.' : 'You choose what to share in Chrome’s screen picker.' }}
      </p>
      <details v-if="mode !== 'video'" class="privacy-note">
        <summary>About your privacy</summary>
        <p>Recordings are saved on this device. AI summaries run locally. Live transcription uses Chrome’s speech recognition service, which may send audio to Google for processing and require an internet connection.</p>
      </details>
    </div>

    <div v-else-if="state === 'processing'" class="flex flex-col items-center justify-center flex-1 gap-4">
      <span class="loading loading-spinner loading-lg" />
      <p class="text-sm text-base-content/70">
        {{ statusText || 'Processing recording...' }}
      </p>
    </div>

    <div v-else-if="state === 'recording' || state === 'paused'" class="flex flex-col items-center justify-center flex-1 gap-6">
      <div class="text-center">
        <p class="text-4xl font-mono">
          {{ formatDuration(duration) }}
        </p>
        <p class="text-base-content/50 mt-1">
          {{ mode === 'audio' ? 'Microphone recording' : mode === 'video' ? 'Screen recording' : micEnabled ? 'Screen + microphone' : 'Screen + tab audio' }}
        </p>
      </div>

      <div class="flex gap-2">
        <button
          v-if="state === 'recording'"
          class="btn btn-warning btn-sm"
          @click="pauseRecording"
        >
          <Icon icon="lucide:pause" class="w-4 h-4" />
          Pause
        </button>
        <button
          v-else
          class="btn btn-success btn-sm"
          @click="resumeRecording"
        >
          <Icon icon="lucide:play" class="w-4 h-4" />
          Resume
        </button>
        <button
          class="btn btn-error btn-sm"
          @click="stopRecording"
        >
          <Icon icon="lucide:square" class="w-4 h-4" />
          Stop
        </button>
      </div>

      <div v-if="statusText" class="text-sm text-base-content/60">
        {{ statusText }}
      </div>

      <div v-if="mode !== 'video' && (segments.length > 0 || interimTranscript)" class="w-full max-w-md">
        <div class="divider my-2">
          Live Transcript
        </div>
        <div class="bg-base-300 rounded-lg p-3 max-h-40 overflow-y-auto text-sm">
          <div class="space-y-1">
            <div
              v-for="(segment, index) in segments"
              :key="index"
            >
              <span class="text-base-content/40">[{{ formatDuration(segment.start) }}]</span>
              <span class="ml-2">{{ segment.text }}</span>
            </div>
            <div v-if="interimTranscript" class="text-base-content/60 italic">
              <span class="text-base-content/40">[live]</span>
              <span class="ml-2">{{ interimTranscript }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>

    <div v-else-if="showPreview" class="flex flex-col flex-1 gap-4">
      <div class="flex-1 bg-base-300 rounded-lg overflow-hidden">
        <video
          v-if="previewUrl && mode !== 'audio'"
          controls
          :src="previewUrl"
          class="w-full h-full object-contain"
        />
        <audio
          v-else-if="previewUrl"
          controls
          :src="previewUrl"
          class="w-full"
        />
      </div>

      <div v-if="statusText" class="text-center text-sm">
        {{ statusText }}
      </div>

      <div class="flex flex-wrap gap-2 justify-center">
        <button
          class="btn btn-sm btn-primary"
          @click="openRecordings(currentRecordingId)"
        >
          <Icon icon="lucide:play-square" class="w-4 h-4" />
          View Recording
        </button>
        <button
          class="btn btn-sm btn-secondary"
          @click="openRecordings()"
        >
          <Icon icon="lucide:folder-open" class="w-4 h-4" />
          View All
        </button>
        <button
          class="btn btn-sm btn-ghost"
          @click="startRecording"
        >
          <Icon icon="lucide:circle" class="w-4 h-4" />
          New Recording
        </button>
      </div>

      <div v-if="recordingSummary || summaryProgress.status !== 'idle'" class="w-full">
        <div class="divider my-2">
          Summary
        </div>

        <div v-if="summaryProgress.status === 'checking' || summaryProgress.status === 'summarizing'" class="bg-base-300 rounded-lg p-4">
          <div class="flex items-center gap-3">
            <span class="loading loading-spinner loading-sm" />
            <span class="text-sm">
              {{ summaryProgress.status === 'checking' ? 'Checking AI...' : (summaryProgress.message || 'Generating summary...') }}
            </span>
          </div>
          <progress
            v-if="summaryProgress.status === 'summarizing' && summaryProgress.progress > 0"
            class="progress progress-primary mt-2"
            :value="summaryProgress.progress"
            max="100"
          />
        </div>

        <div v-else-if="summaryProgress.status === 'unavailable'" class="bg-base-300 rounded-lg p-4 space-y-3" role="status">
          <p class="text-sm text-warning">
            {{ summaryProgress.error || 'AI summaries are not available right now.' }}
          </p>
          <p class="text-sm text-base-content/70">
            Your recording and transcript are saved. You can add a summary after preparing AI.
          </p>
          <button v-if="aiReady" class="btn btn-primary btn-sm" @click="retrySummary">
            Generate summary
          </button>
        </div>

        <div v-else-if="recordingSummary" class="bg-base-300 rounded-lg p-4">
          <div class="summary-content" v-html="renderSummaryToHtml(recordingSummary)" />
        </div>
      </div>

      <div v-if="segments.length > 0" class="w-full">
        <div class="divider my-2">
          Transcript
        </div>
        <div class="bg-base-300 rounded-lg p-3 max-h-48 overflow-y-auto text-sm">
          <div class="space-y-1">
            <div
              v-for="(segment, index) in segments"
              :key="index"
            >
              <span class="text-base-content/40">[{{ formatDuration(segment.start) }}]</span>
              <span class="ml-2">{{ segment.text }}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  </main>
</template>

<style scoped>
.studio {
  min-height: 100dvh;
  padding: 20px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  font-size: 14px;
  line-height: 1.5;
}

.studio-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--color-base-300);
}
.ai-status {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  padding: 8px 10px;
  border-radius: 9px;
  background: var(--color-base-300);
  color: color-mix(in oklch, var(--color-base-content) 72%, transparent);
  font-size: 12px;
  line-height: 1.45;
}
.ai-status-dot {
  flex-shrink: 0;
  width: 7px;
  height: 7px;
  margin-top: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.55;
}
.ai-status-dot.is-busy {
  background: var(--color-primary);
  opacity: 1;
  animation: ai-status-pulse 1.8s ease-in-out infinite;
}
.ai-status-dot.is-ready {
  background: var(--color-success);
  opacity: 1;
}
.ai-status-dot.is-warning {
  background: var(--color-warning);
  opacity: 1;
}
.ai-status-text {
  min-width: 0;
}
.ai-status-body {
  flex: 1;
  min-width: 0;
  display: grid;
  gap: 6px;
}
.ai-status-progress {
  height: 4px;
  min-height: 4px;
}
@keyframes ai-status-pulse {
  50% {
    opacity: 0.35;
  }
}
.brand {
  display: flex;
  align-items: center;
  gap: 9px;
  font-size: 17px;
  font-weight: 750;
  text-decoration: none;
}
.brand-caption {
  display: block;
  margin-top: 1px;
  font-size: 10px;
  font-weight: 400;
  color: color-mix(in oklch, var(--color-base-content) 60%, transparent);
}
.library-button {
  padding-inline: 10px;
  min-height: 40px;
}
.library-button svg,
.setup-icon svg {
  width: 19px;
  height: 19px;
  flex-shrink: 0;
}
.recording-setup {
  display: grid;
  gap: 16px;
}
.studio-intro {
  padding: 8px 0 4px;
}
.studio-intro h1 {
  font-size: 26px;
  letter-spacing: -0.035em;
  line-height: 1.2;
  font-weight: 700;
  margin-bottom: 8px;
}
.capture-fieldset {
  min-width: 0;
}
.section-label {
  font-size: 13px;
  font-weight: 650;
  margin-bottom: 9px;
}
.capture-options {
  display: grid;
  grid-template-columns: 1.25fr 0.9fr 1fr;
  gap: 6px;
}
.capture-option {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 9px;
  padding: 14px 4px 12px;
  border: 1px solid var(--color-base-300);
  border-radius: 12px;
  font-size: 11px;
  font-weight: 600;
  background: var(--color-base-100);
  cursor: pointer;
  transition:
    background-color 140ms ease,
    border-color 140ms ease;
}
.capture-option svg {
  width: 23px;
  height: 23px;
}
.capture-option:hover {
  border-color: color-mix(in oklch, var(--color-primary) 50%, transparent);
}
.capture-option.selected {
  background: color-mix(in oklch, var(--color-primary) 10%, var(--color-base-100));
  border-color: var(--color-primary);
  color: var(--color-primary);
}
.capture-description {
  font-size: 12px;
  line-height: 1.5;
  color: color-mix(in oklch, var(--color-base-content) 65%, transparent);
  min-height: 36px;
  margin-top: 9px;
}
.section-heading {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 4px 8px;
}
.section-heading .section-label {
  margin: 0;
}
.mic-card {
  padding: 16px;
  background: var(--color-base-100);
  border: 1px solid var(--color-base-300);
  border-radius: 16px;
}
.mic-card-heading {
  display: flex;
  align-items: center;
  gap: 10px;
}
.mic-card-heading h3 {
  font-size: 14px;
  font-weight: 650;
}
.setup-icon {
  display: grid;
  place-items: center;
  width: 32px;
  height: 32px;
  border-radius: 10px;
  background: var(--color-base-200);
  color: var(--color-primary);
}
.setup-badge {
  margin-left: auto;
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  background: var(--color-base-200);
  border-radius: 6px;
}
.setup-description {
  font-size: 13px;
  line-height: 1.6;
  margin: 10px 0 14px;
  color: color-mix(in oklch, var(--color-base-content) 70%, transparent);
  overflow-wrap: anywhere;
}
.mic-card .btn {
  min-height: 36px;
  height: auto;
  padding-block: 7px;
  white-space: normal;
}
.recording-action {
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: grid;
  gap: 10px;
  padding: 12px 0 4px;
  background: var(--color-base-200);
}
.start-button {
  width: 100%;
  min-height: 48px;
  border-radius: 12px;
  font-size: 14px;
  font-weight: 700;
}
.record-dot {
  width: 12px;
  height: 12px;
  border: 2px solid currentColor;
  border-radius: 50%;
}
.action-caption {
  text-align: center;
  font-size: 11px;
  color: color-mix(in oklch, var(--color-base-content) 60%, transparent);
}
.privacy-note {
  font-size: 11px;
  line-height: 1.6;
  color: color-mix(in oklch, var(--color-base-content) 65%, transparent);
  text-align: center;
}
.privacy-note summary {
  cursor: pointer;
  width: fit-content;
  margin: 0 auto;
  padding: 6px;
}
.privacy-note p {
  text-align: left;
  padding-top: 6px;
}
button:focus-visible,
a:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
}
.btn {
  transition:
    background-color 140ms ease,
    transform 100ms ease;
}
.btn:active {
  transform: scale(0.98);
}
@media (min-width: 600px) {
  .studio {
    max-width: 480px;
    margin: auto;
  }
}
@media (max-width: 340px) {
  .studio {
    padding: 14px;
  }
  .brand-caption {
    display: none;
  }
}
@media (prefers-reduced-motion: reduce) {
  .btn,
  .capture-option {
    transition: none;
    animation: none;
  }
  .ai-status-dot {
    animation: none;
  }
}

.summary-content ul {
  list-style: disc;
  padding-left: 1.25rem;
}

.summary-content li {
  margin-bottom: 0.25rem;
}

.summary-content li:last-child {
  margin-bottom: 0;
}

.summary-content p {
  margin-bottom: 0.5rem;
}

.summary-content p:last-child {
  margin-bottom: 0;
}
</style>

<script setup lang="ts">
import type { AvailabilityResult } from '@/src/utils/aiTranscriber'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { browser } from 'wxt/browser'
import { checkAvailability, downloadAiModel } from '@/src/utils/aiTranscriber'

withDefaults(defineProps<{ compact?: boolean }>(), { compact: false })
const emit = defineEmits<{
  ready: [available: boolean]
  status: [status: { phase: 'checking' | 'ready' | 'preparing' | 'downloadable' | 'unavailable', progress: number | null, stalled: boolean }]
}>()
const availability = ref<AvailabilityResult>({ available: false })
const checking = ref(true)
const preparing = ref(false)
const progress = ref<number | null>(null)
const error = ref('')
const notice = ref('')
const stalled = ref(false)
const platform = ref<string | null>(null)
const copyNotice = ref('')
const FLATPAK_COMMAND = 'flatpak override --user --filesystem=/tmp com.google.Chrome'
const STALL_WARNING_MS = 90_000
let stallTimer: ReturnType<typeof setTimeout> | undefined
// The optional download never blocks recording; this status is observational.
const phase = computed(() => {
  if (preparing.value)
    return 'preparing'
  if (checking.value)
    return 'checking'
  if (availability.value.available)
    return 'ready'
  if (availability.value.downloadable)
    return 'downloadable'
  return 'unavailable'
})
const compatibilityLabel = computed(() => {
  switch (phase.value) {
    case 'preparing': return 'Preparing'
    case 'checking': return 'Checking'
    case 'ready': return 'Ready'
    case 'downloadable': return 'Compatible'
    default: return 'Unavailable'
  }
})
watch([phase, progress, stalled], () => {
  emit('status', { phase: phase.value, progress: progress.value, stalled: stalled.value })
}, { immediate: true })

function resetStallWarning() {
  clearTimeout(stallTimer)
  stalled.value = false
  stallTimer = setTimeout(() => {
    stalled.value = true
  }, STALL_WARNING_MS)
}

function clearStallWarning() {
  clearTimeout(stallTimer)
  stallTimer = undefined
  stalled.value = false
}
let controller: AbortController | undefined
let mounted = false
let recovered = false
let revision = 0

async function checkPlatform() {
  try {
    const { os } = await browser.runtime.getPlatformInfo()
    if (mounted)
      platform.value = os
  }
  catch {
    // Keep the optional Flatpak guidance accessible if the OS check fails.
  }
}

async function copyFlatpakCommand() {
  try {
    await navigator.clipboard.writeText(FLATPAK_COMMAND)
    copyNotice.value = 'Command copied.'
  }
  catch {
    copyNotice.value = 'Could not copy. Select the command and copy it manually.'
  }
}

async function recheck() {
  if (preparing.value)
    return
  const current = ++revision
  checking.value = true
  const result = await checkAvailability()
  if (!mounted || current !== revision)
    return
  availability.value = result
  checking.value = false
  emit('ready', result.available)
}

async function prepare() {
  if (preparing.value)
    return
  ++revision
  checking.value = false
  preparing.value = true
  progress.value = null
  error.value = ''
  notice.value = ''
  recovered = false
  controller = new AbortController()
  const signal = controller.signal
  resetStallWarning()
  try {
    // The utility calls Summarizer.create immediately, preserving this click.
    await downloadAiModel((value) => {
      if (mounted)
        progress.value = value
      resetStallWarning()
    }, signal)
    if (!mounted || signal.aborted)
      return
    availability.value = { available: true, availability: 'available', downloadable: false }
    emit('ready', true)
  }
  catch (cause) {
    if (!mounted)
      return
    if (signal.aborted) {
      if (recovered) {
        notice.value = 'Chrome reports the model is ready.'
        emit('ready', true)
      }
      else {
        notice.value = 'Stopped waiting. Chrome may continue its browser-managed download; recheck readiness when you return.'
      }
    }
    else {
      progress.value = null
      error.value = cause instanceof Error ? cause.message : String(cause)
      emit('ready', false)
    }
  }
  finally {
    clearStallWarning()
    if (mounted) {
      preparing.value = false
      controller = undefined
    }
  }
}

async function checkWhilePreparing() {
  if (!preparing.value)
    return
  checking.value = true
  notice.value = ''
  const result = await checkAvailability()
  checking.value = false
  if (!mounted)
    return
  if (result.available) {
    recovered = true
    controller?.abort()
    availability.value = result
    progress.value = 100
    notice.value = 'Chrome reports the model is ready.'
  }
  else {
    notice.value = result.availability === 'downloading'
      ? 'Chrome still reports the model download in progress.'
      : 'Chrome still reports the model as not ready yet.'
  }
}

function onFocus() {
  void recheck()
}
function onVisibility() {
  if (document.visibilityState === 'visible')
    void recheck()
}

onMounted(() => {
  mounted = true
  void checkPlatform()
  void recheck()
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onVisibility)
})
onBeforeUnmount(() => {
  mounted = false
  ++revision
  clearStallWarning()
  controller?.abort()
  window.removeEventListener('focus', onFocus)
  document.removeEventListener('visibilitychange', onVisibility)
})
</script>

<template>
  <section class="ai-model-setup rounded-2xl border border-base-300 bg-base-100" :class="compact ? 'p-4' : 'p-5'" aria-label="Local AI summary setup">
    <div class="flex items-start gap-3">
      <svg class="h-5 w-5 shrink-0 text-primary mt-1" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5L12 3Z" /></svg>
      <div class="min-w-0 flex-1">
        <p v-if="!compact" class="text-xs uppercase tracking-widest text-base-content/55">
          Optional · Chrome built-in AI
        </p>
        <h2 class="text-base font-semibold" :class="{ 'mt-1': !compact }">
          Local AI summaries
          <span
            class="ml-2 badge badge-sm"
            :class="{ 'badge-success': phase === 'ready', 'badge-primary': phase === 'preparing', 'badge-info': phase === 'downloadable', 'badge-ghost': phase === 'checking', 'badge-warning': phase === 'unavailable' }"
          >{{ compatibilityLabel }}</span>
        </h2>
        <div class="text-sm text-base-content/75 mt-2" role="status" aria-live="polite">
          <p v-if="preparing">
            {{ progress === null ? 'Waiting for Chrome to report download progress…' : `Preparing model: ${progress}%` }}
          </p>
          <p v-else-if="checking">
            Checking this browser’s AI readiness…
          </p>
          <p v-else-if="availability.available">
            Ready on this browser. Summaries and chapters run on this device.
          </p>
          <p v-else-if="availability.downloadable">
            This device supports local AI. {{ availability.availability === 'downloading' ? 'Chrome reports a model download in progress.' : 'Prepare the model to enable summaries and chapters.' }}
          </p>
          <p v-else>
            This device can’t run Chrome’s local AI right now.
          </p>
        </div>
        <p v-if="preparing" class="text-sm text-base-content/70 mt-2">
          You can record while Chrome prepares AI in the background. Keep this panel open.
        </p>
        <p v-if="preparing && stalled" class="text-sm text-warning mt-2" role="status">
          Chrome hasn’t reported progress recently. It may still be working; recording is unaffected.
        </p>
        <progress v-if="preparing" class="progress progress-primary w-full mt-3" :value="progress ?? undefined" max="100" aria-label="AI model preparation" />
        <p v-if="error" class="text-sm text-error mt-2 break-words" role="alert">
          {{ error }}
        </p>
        <p v-if="notice" class="text-sm text-base-content/75 mt-2" role="status">
          {{ notice }}
        </p>
        <div class="flex flex-wrap items-center gap-2 mt-3">
          <button v-if="preparing" type="button" class="btn btn-ghost btn-sm" :disabled="checking" @click="checkWhilePreparing">
            Check readiness
          </button>
          <button v-if="preparing" type="button" class="btn btn-ghost btn-sm" @click="controller?.abort()">
            Stop waiting
          </button>
          <button v-else-if="!checking && availability.downloadable" type="button" class="btn btn-primary btn-sm" @click="prepare">
            {{ error ? 'Retry download' : 'Prepare AI' }}
          </button>
          <button v-if="!preparing" type="button" class="btn btn-ghost btn-sm" :disabled="checking" @click="recheck">
            Recheck
          </button>
          <details class="min-w-0 open:w-full">
            <summary class="btn btn-ghost btn-sm">
              {{ stalled ? 'Troubleshoot' : 'Help & requirements' }}
            </summary>
            <div class="text-sm text-base-content/65 mt-2 space-y-2">
              <p v-if="availability.reason">
                {{ availability.reason }}
              </p>
              <p>Recording and transcription do not require this model. Chrome needs supported hardware, sufficient free disk space, and an unmetered network.</p>
              <p>For a stalled download, check your connection and free disk space. Open <code>chrome://components</code> in Chrome; an “Update error” under “Optimization Guide Manifest Component” means Chrome’s component installation failed.</p>
              <p>After addressing the issue, fully quit and reopen Chrome, then choose Prepare AI again.</p>
              <details v-if="platform === null || platform === 'linux'" class="rounded-lg border border-base-300 p-3">
                <summary class="cursor-pointer font-medium text-base-content">
                  Using Flatpak Chrome on Linux?
                </summary>
                <div class="mt-3 space-y-2">
                  <p>Only for Flathub Google Chrome (<code>com.google.Chrome</code>). Unsure? Run <code>flatpak ps</code> in a terminal.</p>
                  <ol class="list-decimal space-y-3 pl-5">
                    <li>Check host temporary space with <code>df -h /tmp</code>. Chrome may need roughly twice the model download size, which varies by version.</li>
                    <li>
                      If the host has enough space, run this command. It gives Chrome read/write access to the shared host <code>/tmp</code> until removed, reducing Flatpak isolation; <code>/tmp</code> may also use RAM.
                      <div class="rounded-lg bg-base-200 p-2 mt-2">
                        <code class="block break-words select-all">{{ FLATPAK_COMMAND }}</code>
                        <button type="button" class="btn btn-ghost btn-xs mt-1" aria-label="Copy Flatpak permission command" @click="copyFlatpakCommand">
                          Copy command
                        </button>
                        <p v-if="copyNotice" role="status">
                          {{ copyNotice }}
                        </p>
                      </div>
                    </li>
                    <li>Fully quit Chrome, including background processes, reopen it, and choose Prepare AI again.</li>
                  </ol>
                  <details>
                    <summary class="cursor-pointer font-medium">
                      Remove the permission
                    </summary>
                    <p class="mt-2">
                      Run this command, then fully restart Chrome. Future model updates may need the temporary space again.
                    </p>
                    <code class="block mt-2 break-words select-all">flatpak override --user --nofilesystem=/tmp com.google.Chrome</code>
                  </details>
                </div>
              </details>
              <a class="link link-primary" href="https://developer.chrome.com/docs/ai/summarizer-api#review-the-hardware-requirements" target="_blank" rel="noopener noreferrer">Chrome AI requirements</a>
            </div>
          </details>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.ai-model-setup :is(button, a, summary):focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
}
@media (prefers-reduced-motion: reduce) {
  .ai-model-setup * {
    transition: none;
    animation: none;
  }
}
</style>

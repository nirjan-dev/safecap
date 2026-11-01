<script lang="ts" setup>
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { getMicrophoneErrorMessage, grantMicrophoneAccess } from '@/src/utils/microphone'

const pending = ref(false)
const complete = ref(false)
const errorMessage = ref('')
const permission = ref<PermissionState | 'unknown'>('unknown')
let permissionStatus: PermissionStatus | undefined
let disposed = false

function updatePermission() {
  if (!disposed && permissionStatus) {
    permission.value = permissionStatus.state
    if (permission.value !== 'granted')
      complete.value = false
  }
}

onMounted(async () => {
  try {
    const status = await navigator.permissions.query({ name: 'microphone' as PermissionName })
    if (disposed)
      return
    permissionStatus = status
    updatePermission()
    status.addEventListener('change', updatePermission)
  }
  catch {
    // Permission introspection is optional; the visible gesture is authoritative.
  }
})

onBeforeUnmount(() => {
  disposed = true
  permissionStatus?.removeEventListener('change', updatePermission)
})

async function enableMicrophone() {
  if (pending.value)
    return
  pending.value = true
  errorMessage.value = ''
  try {
    // Acquisition starts synchronously within this button gesture. The helper
    // always stops probe tracks, including a stream arriving after unmount.
    await grantMicrophoneAccess()
    if (!disposed)
      complete.value = true
  }
  catch (error) {
    if (!disposed)
      errorMessage.value = getMicrophoneErrorMessage(error)
  }
  finally {
    if (!disposed)
      pending.value = false
  }
}

function closeTab() {
  window.close()
}
</script>

<template>
  <main class="setup-page">
    <section class="setup-card bg-base-200 border border-base-300" aria-labelledby="setup-title">
      <div class="setup-brand text-primary">
        <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <rect x="8" y="2" width="8" height="13" rx="4" />
          <path d="M5 10v2a7 7 0 0 0 14 0v-2M12 19v3M8 22h8" />
        </svg>
        <span>SafeCap</span>
      </div>
      <p class="setup-eyebrow">
        Microphone setup
      </p>
      <template v-if="complete">
        <h1 id="setup-title">
          Your microphone is ready
        </h1>
        <p role="status" class="text-success">
          Access confirmed. The microphone check has stopped — nothing is being recorded.
        </p>
        <p>Return to the SafeCap side panel to start recording. If it is closed, click SafeCap in Chrome’s extensions menu.</p>
        <button class="btn btn-primary" type="button" @click="closeTab">
          Close tab
        </button>
      </template>
      <template v-else>
        <h1 id="setup-title">
          Let your voice in
        </h1>
        <p>Enable microphone access for voice recordings and narration. Chrome needs this full tab to show its permission prompt.</p>
        <div class="setup-note bg-base-300">
          <strong>A quick permission check, not a recording</strong>
          <p>We briefly open your microphone, then immediately release it. Screen recording is available without this step.</p>
        </div>
        <p v-if="permission === 'denied'" class="text-warning">
          Chrome currently reports microphone access as blocked. Review SafeCap’s microphone permission in Chrome’s site settings. If Chrome already permits access, check your operating system’s microphone privacy settings.
        </p>
        <p v-if="errorMessage" role="alert" class="text-error">
          {{ errorMessage }}
        </p>
        <p v-if="pending" role="status">
          Waiting for Chrome… Check for the microphone permission prompt in this tab.
        </p>
        <div class="setup-actions">
          <button class="btn btn-primary" type="button" :disabled="pending" :aria-busy="pending" @click="enableMicrophone">
            {{ pending ? 'Waiting for microphone…' : errorMessage ? 'Try again' : permission === 'granted' ? 'Confirm microphone access' : 'Enable microphone' }}
          </button>
          <button class="btn btn-ghost" type="button" @click="closeTab">
            Close tab
          </button>
        </div>
        <p class="setup-footnote">
          This permission check is not recorded. You can change microphone access later in Chrome’s site settings.
        </p>
      </template>
    </section>
  </main>
</template>

<style scoped>
.setup-page {
  min-height: 100dvh;
  display: grid;
  place-items: center;
  padding: 24px 16px;
  font-size: 15px;
  line-height: 1.6;
}
.setup-card {
  width: 100%;
  max-width: 520px;
  padding: clamp(20px, 5vw, 36px);
  border-radius: 24px;
  display: grid;
  gap: 20px;
}
.setup-brand {
  display: flex;
  align-items: center;
  gap: 10px;
  font-weight: 700;
}
.setup-eyebrow {
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
  color: var(--color-base-content);
  opacity: 0.65;
}
h1 {
  font-size: clamp(24px, 5vw, 30px);
  font-weight: 700;
  line-height: 1.2;
  letter-spacing: -0.025em;
}
.setup-note {
  padding: 16px;
  border-radius: 14px;
  font-size: 14px;
}
.setup-note p {
  margin-top: 6px;
}
.setup-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
}
.setup-actions .btn {
  height: auto;
  min-height: 44px;
  white-space: normal;
}
.setup-footnote {
  font-size: 14px;
  opacity: 0.65;
}
button:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 4px;
}
@media (prefers-reduced-motion: reduce) {
  .btn {
    animation: none;
    transition: none;
  }
}
</style>

# SafeCap

**The Private Recording Studio for your Browser.**

SafeCap is a local-first browser extension for recording demos and meetings. Recordings and AI summaries stay on your machine, with no account required. Live transcription uses Chrome's speech recognition service, which may send audio to Google for processing and require an internet connection.

[Chrome Web Store](https://chromewebstore.google.com/detail/safecap/jbghdaimglclkedejlobbpmfiealoepf) · [Product page](https://safecap.nirjan.net/)

## Why SafeCap?

- **Local Storage**: Recordings are saved on your device, not uploaded to SafeCap servers.
- **Browser-native capture**: Record a screen, window, or tab, with available shared audio and optional microphone input.
- **Local library**: Find, play, download, and delete recordings stored in the extension.
- **Optional AI**: On supported devices, Chrome's built-in Summarizer can create local summaries and chapters.

## Use Cases

- **Product Demos**: Record walkthroughs of applications and prototypes.
- **Meeting Reference**: Save browser-based meetings locally, subject to meeting consent rules.
- **Bug Reports**: Capture the steps to reproduce an issue with optional narration.

## Project Philosophy

- **Data Ownership**: You own the bytes. We don't even have a "Upload" button by default.
- **Transparency**: Our source code is public for anyone to audit.
- **Simplicity**: One-click to start, one-click to finish. No friction.

## Your First Recording

1. Open SafeCap from Chrome's extensions menu and choose **Screen + audio**, **Screen**, or **Microphone**.
2. To include your voice, choose **Enable microphone**. SafeCap opens a setup tab where Chrome can show the permission prompt. Confirm access there, then return to the side panel. The check stops the microphone immediately; it is not a recording.
3. Optionally choose **Prepare AI** before recording. The card shows whether this device supports Chrome's local AI, plus real download progress. You can start recording immediately; the download continues while the side panel stays open, and a status strip keeps showing its progress during recording. Recording and live transcription do not require this model.
4. Choose **Start recording**. For screen modes, select what to share in Chrome's picker and enable tab audio there if needed. Microphone mode requires mic setup first.

Microphone on/off is remembered across panel reloads. If access is blocked, the setup tab explains how to review Chrome and operating-system permissions. Recording continues with shared tab audio if an optional mic becomes unavailable.

AI setup is also available at the top of the recordings library, even before you have recordings. Saved transcripts without a summary have a **Generate summary** action in the player once AI is ready. No first-time model download starts automatically after a recording; the recording and transcript remain saved if AI is unavailable. **Stop waiting** dismisses the setup wait, but Chrome may continue its browser-managed download.

If preparation reports no progress for 90 seconds, the card warns that Chrome may still be working without cancelling it. **Check readiness** asks Chrome directly whether the model has become usable; if so, it stops waiting and marks AI ready. **Help & requirements** provides troubleshooting even before the warning appears. Recording is never blocked.

### Troubleshooting a stuck AI download

Chrome downloads Gemini Nano through its component updater, not through SafeCap. Chrome can continue reporting the model as `downloading` after a component installation error.

1. Check that your connection is unmetered and that Chrome has enough free disk space.
2. Open `chrome://components`. An **Update error** under **Optimization Guide Manifest Component: nano_v3…** indicates Chrome's component installation failed.
3. Address the issue, fully quit and reopen Chrome, then choose **Prepare AI** again.

**Flatpak Google Chrome on Linux:** Chrome's sandboxed temporary folder may be too small even when the profile disk has enough free space. The extension can detect Linux, not whether Chrome was installed as a Flatpak; use `flatpak ps` to check whether `com.google.Chrome` is running as a Flatpak. Model sizes vary, and Chrome's updater may need roughly twice the download size free in its temporary folder. For the model encountered during development, a 4.3 GB download required about 8.5 GB of temporary space.

Check the host's available temporary space with `df -h /tmp`. If it is large enough, the following override lets Flatpak Chrome use it instead. This grants Chrome read/write access to the host's shared `/tmp`, reducing sandbox isolation; `/tmp` may also be RAM-backed and consume significant memory. It applies only after Chrome fully exits and restarts:

```bash
flatpak override --user --filesystem=/tmp com.google.Chrome
# To remove the permission later:
flatpak override --user --nofilesystem=/tmp com.google.Chrome
```

Restart Chrome after changing either permission. Removing the permission restores isolation for `/tmp`, but future model updates may need additional temporary space again. The commands target the Flathub Google Chrome package `com.google.Chrome`, not other Chromium packages.

Chrome determines AI eligibility. Its [requirements](https://developer.chrome.com/docs/ai/summarizer-api#review-the-hardware-requirements) include supported hardware, an unmetered network, and sufficient disk space. The documented 22 GB is a **free-space requirement**, not the model's download size.

When adding a new WXT entrypoint during development, restart `pnpm dev` and reload the unpacked extension so Chrome can load the new page.

## Development

### Prerequisites

- Node.js (see `.nvmrc`)
- pnpm

### Quick Start

```bash
pnpm install
pnpm dev
```

### Architecture

#### Recording Flow

1. **Background** (`entrypoints/background.ts`) opens the side panel from the toolbar action and handles recording metadata messages.
2. **Side panel** (`entrypoints/sidepanel/App.vue`) uses `getDisplayMedia()` and, optionally, `getUserMedia()`. Web Audio mixes tab and microphone tracks; `MediaRecorder` streams directly into OPFS.
3. **Live transcription** uses Chrome's Web Speech API during audio-enabled recording modes. Transcripts are saved separately in OPFS.
4. **Local AI** uses Chrome's built-in Summarizer API for summaries and chapters when the model is already prepared.

#### Microphone Support

- **Permission setup**: `entrypoints/micsetup/` requests access only from a visible button click in a full extension tab. Side panels cannot reliably display the permission prompt.
- **State**: `src/utils/microphone.ts` stores the user's `micEnabled` preference in `chrome.storage.local`. Storage-change events synchronize the setup tab and side panel; granting permission alone does not override a saved off preference.
- **Resource ownership**: Setup probe tracks stop before success is saved. Acquisition times out after 10 seconds; streams arriving after timeout are stopped.
- **Audio mixing**: Tab audio is routed to speakers and the recorder; the mic is routed only to the recorder.
- **Fallback**: Screen + audio can continue without a microphone. Microphone-only recording requires access.

#### Model Preparation

`components/AiModelSetup.vue` is shared by the side panel and library. `downloadAiModel()` calls `Summarizer.create()` directly from the user's click, reports Chrome's actual download progress, propagates failures, and destroys its temporary session. Cancelling stops this caller waiting and cleans up late sessions; it does not promise to stop Chrome's download.

Preparation and generation use the same English session configuration: `expectedInputLanguages: ['en']`, `expectedContextLanguages: ['en']`, and `outputLanguage: 'en'`, matching the live transcript and shared prompts. Chrome warns that omitting `outputLanguage` can reduce output quality and prevent proper output-safety attestation.

The setup card emits a status event with phase, progress, and stall state. The side panel keeps the card mounted during recording so progress continues to update while the card itself is hidden, and shows a status strip above the recording controls. Silence for 90 seconds surfaces troubleshooting without cancelling preparation. Background generation checks readiness without triggering downloads. Unsupported devices retain recording and transcript functionality.

#### Storage

Recordings use OPFS (Origin Private File System) for video storage and `chrome.storage.local` for metadata:

- `local:recordings` - Metadata only (id, name, duration, size, timestamps)
- `opfs:recordings/*.webm` - Video files streamed directly to disk

This separation lets the library load metadata before fetching a recording file. Browser storage, available disk space, and device resources still limit recording size and duration.

#### Loading Recordings

The recordings page uses **lazy loading**:

1. Page load fetches only metadata (fast, minimal memory)
2. User clicks "Play" → fetches blob from OPFS for that specific recording
3. User closes player → blob reference released for garbage collection

The library retrieves a recording file when needed rather than loading every video on page load.

### Technology Stack

- **Framework**: [WXT](https://wxt.dev/) - Browser extension framework
- **Frontend**: Vue 3 + TypeScript
- **Styling**: Tailwind CSS + Daisy UI
- **Package Manager**: pnpm

## Licensing

SafeCap is source-available under the **PolyForm Perimeter License 1.0.0**. See the [LICENSE](LICENSE) file for the complete terms.

Required Notice: Copyright (C) Nirjan Khadka.

## Roadmap

Possible future work includes recording reliability improvements, annotations, and additional export formats. These are not current features.

---

Built with ❤️ for privacy-conscious developers.

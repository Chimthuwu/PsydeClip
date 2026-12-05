# PsydeClip: development notes

[← Back to the README](../README.md)

---

## 🧠 How it works

```mermaid
flowchart LR
  subgraph WIN[Windows Audio Stack]
    WASAPI[("WASAPI<br/>Speakers / Headphones<br/>VoiceMeeter")]
    Capture["desktopCapturer<br/>(Chromium)"]
  end

  subgraph BACKEND["Electron Main Process (Node)"]
    Helper[("recordr-loopback.exe<br/>NAudio · WasapiLoopbackCapture")]
    Save["saveWebm()<br/>formatFileName()"]
    Tray["Tray · recent-saves<br/>elapsed-time ticker"]
    Settings[("JSON settings<br/>%APPDATA%/PsydeClip")]
    Hotkey["globalShortcut"]
  end

  subgraph RENDERER["Electron Renderer (React)"]
    Worklet["AudioWorkletProcessor<br/>(Bytes → Float32 → MediaStreamDestination)"]
    Analyser["AudioAnalyser<br/>Oscilloscope · Spectrum · Spectrogram"]
    Recorder["MediaRecorder<br/>+ Ring Buffer"]
  end

  WASAPI == Float32 PCM ===> Helper
  Capture == WebRTC ===> Analyser
  Helper == IPC: loopbackSamples ===> Worklet
  Worklet ==> Analyser
  Worklet ==> Recorder
  Analyser -. frames .-> Recorder
  Recorder == save snapshot ==> Save
  Save ==> Tray
  Hotkey --> Renderer
  Settings <--> Save
  Settings <--> Tray
```

**Rolling flow**

1. App boots. Pick a source (a screen / window) or a loopback device (Speakers / Headphones / VoiceMeeter / …).
2. A `MediaStream` opens against the chosen audio path. In *desktop* mode we go through Chromium's loopback mixer; in *loopback* mode the `.exe` helper pumps Float32-LE samples back over IPC into an in-DOM `AudioWorkletProcessor`, which exposes a `MediaStreamDestination` so the visualizer and `MediaRecorder` see the same node graph.
3. `MediaRecorder` emits ~1 s Opus chunks to a **rolling ring buffer** capped at `bufferSeconds` (default 300s / 5 min). Older chunks are pruned in O(1).
4. **Save** → the renderer concatenates the current buffer into one `Blob`, sends the bytes to the main process over IPC, `saveWebm()` writes them with the substituted filename template, and `tray.notifySaveCompleted()` pushes the file into the recent-saves ring buffer. (The hotkey is a separate path: in rolling mode it starts/stops a **clip**, which streams to a temp file and never touches the rolling buffer.)

---

## 🚀 Quick start

You need **Node ≥ 18**, **Rust-free environment** (no native module rebuild needed for the WASAPI helper), **Windows 10 or 11** (loopback backend; desktop backend works everywhere Electron 30 ships).

```bash
git clone https://github.com/Chimthuwu/PsydeClip
cd PsydeClip
npm install
npm run dev
```

That's it. Vite serves the renderer on `http://127.0.0.1:5173` and Electron compiles + launches against it. DevTools opens detached. Renderer changes hot-reload; main-process changes need a relaunch.

When the window opens:

1. Click ⚙ **Settings** → **Pick folder** → choose where recordings land
2. Bottom dropdown → pick a screen/window (Spotify, Bitwig, …) **or** switch the **Capture backend** radio to **Per-output device (WASAPI)** and pick your speakers
3. Hit **Start** (or press <kbd>Alt</kbd>+<kbd>R</kbd> to cut a clip on its own)
4. Play something; the visualizer fills in. **Save last 5 min** writes the rolling buffer to disk — toast confirms. The hotkey records a *clip* instead, leaving the rolling buffer untouched.

---

## 🏗️ Build a packaged app

```bash
npm run package
```

Outputs to `release/`. The unpacked Windows app lives in `release/win-unpacked/PsydeClip.exe`. To re-pack the asar manually (skipping the winCodeSign symlink-privilege rodeo on some boxes):

```bash
npm run build
mkdir -p /tmp/bundle
rm -rf /tmp/bundle/*
cp -r dist /tmp/bundle/dist
cp package.json /tmp/bundle/package.json
node_modules/.bin/asar pack /tmp/bundle release/win-unpacked/resources/app.asar
```

The .NET helper is **already committed** in `loopback-build/` so first-clone users don't have to bootstrap the SDK.

---

## 🧩 Project layout

```
PsydeClip/
├── src/
│   ├── main/        Electron main process (TypeScript, CJS)
│   ├── preload/     Type-safe contextBridge between main and renderer
│   ├── renderer/    React UI (Vite, ESM)
│   └── shared/      Types + helpers shared by both sides
├── native/
│   └── RecordrLoopback/  WASAPI loopback helper (C#, .NET 8, NAudio)
├── loopback-build/        Built helper (committed; ~700 KB apphost + DLLs)
├── scripts/                helper build, icon generation, theme shots, work-area reset, transcribe check
├── spikes/                 throwaway feasibility spikes (Basic Pitch engine, tfjs backend bench)
├── marketing-website/      static landing page (no build step)
├── todo.md                 detailed status / handoff doc
├── release/                output of `npm run package`
└── package.json
```

| Subtree | Role |
|---|---|
| `src/main/` | `BrowserWindow` lifecycle, single-instance lock, hotkey registration, IPC handlers, tray state, file save pipeline |
| `src/preload/` | `contextBridge.exposeInMainWorld('api', …)` with typed methods + `platform` field |
| `src/renderer/` | React hooks + local state, custom dark dropdown listbox, four visualizers (oscilloscope / spectrum / spectrogram / history) |
| `src/shared/` | `IpcChannel` enum, `AppSettings` defaults, token list, helper functions |
| `native/RecordrLoopback/` | Subprocess: NAudio `WasapiLoopbackCapture` → stdout Float32-LE PCM frames |

---

## 🎚️ Capture backends at a glance

### `desktop` (default — works anywhere)

Uses Electron's `desktopCapturer` API. Pick any screen or window that Chromium considers audio-capable; the renderer asks for `getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop', chromeMediaSourceId } } })`. Chromium's screen-capture backend mixes that screen/window's audio into the resulting `MediaStream`. Zero-install; one permission dialog per source on first pick.

### `loopback` (Windows-only, true per-output)

The bundled **`recordr-loopback.exe`** is a tiny self-contained .NET 8 console app built on **NAudio's `WasapiLoopbackCapture`**. It enumerates the system's render endpoints on `list`, and on `capture <deviceId> <sampleRate>` spawns a NAudio loopback reader and dumps Float32-LE interleaved stereo frames to stdout until killed. The Electron main process frames them into `Uint8Array` payloads and forwards them over an IPC channel to the renderer, where an inlined `AudioWorkletProcessor` decodes them into an `AudioNode` that connects to a `MediaStreamAudioDestinationNode`. That destination's `MediaStream` is then fed to *the same* `MediaRecorder` and analyser as the desktop path — so save/visualize behaviour is identical regardless of which path produces the audio.

Why bother: WASAPI loopback is the only way to capture a *specific output* without i) pretending to be a virtual audio cable, ii) capturing the entire system mix, or iii) being at the mercy of Chromium's picker UI.

---

## 🧪 Tray, hotkey, filename template

**Tray menu**

```
● Recording  0:42      ← disabled status pill
─────
Show / hide window
✓ Always on top
─────
Open save folder
Recent saves ▸
  recordr_2026-08-15_03-23-12.webm    12s ago
  recordr_2026-08-15_03-22-48.webm    1m ago
  …
─────
Settings…
─────
Quit PsydeClip
```

**Filename template** — Settings modal has a text input plus token chips. Hit a chip and it inserts at the caret:

| Token | Substituted as |
|---|---|
| `{date}` | `2026-08-15` |
| `{time}` | `03-23-12` |
| `{year}` `{month}` `{day}` `{hour}` `{minute}` `{second}` | each component |
| `{unix}` | seconds since epoch |
| `{mode}` | `rolling` or `traditional` |
| `{device}` | the source / loopback device name (OS-illegal chars stripped) |
| `{counter}` | monotonically incrementing, useful for repeat saves within the same second |

OS-illegal chars (`/\:*?"<>|`) are stripped and run-together `_` collapsed before appending `.webm` if missing.

---

## 🧰 Tech stack

<div align="center">

| Layer | Choice | Why |
|---|---|---|
| Shell | **Electron 30** | Cross-platform desktop, single binary, IPC primitives |
| Renderer | **React 18 + Vite 5** | Fast HMR, ESM, JSX without ceremony |
| Language | **TypeScript 5** everywhere | One type system across main, preload, renderer, shared |
| Slider input | **Native `<input type="range">`** | Avoid wrapping a graph library for one knob |
| Visualizers | **Canvas 2D + Web Audio AnalyserNode** | Sub-millisecond paint, ~3% CPU at idle |
| Audio codec | **WebM / Opus 96 kbps** | Tiny files, universal playback |
| Capture — desktop | **`desktopCapturer` → `getUserMedia`** | First-party Chromium path |
| Capture — loopback | **NAudio `WasapiLoopbackCapture` via a .NET 8 helper** | Single-purpose, no Electron rebuild needed |
| IPC serialization | **`Uint8Array` for PCM, primitives for everything else** | Zero-copy transport via Electron's structured clone |
| Settings store | **JSON in `%APPDATA%/PsydeClip`** | No deps, debuggable in Notepad if needed |
| Iconography | **Procedurally drawn RGBA buffers** | No PNG assets to ship |

</div>

---

## 🐞 Known issues

The list below is what an external user would hit if they pulled the repo right now. Track PRs against this section.

- ✅ **Renderer crash on Start — fixed.** Chromium used to kill the whole renderer (`bad_message.cc(29) … reason 263`) when a *window* source or a stale `sourceId` reached `getUserMedia({chromeMediaSource:'desktop',…})`. A pre-flight guard in `useCapture` now rejects anything that isn't a live `screen:*` id and surfaces it as an ordinary error line.
- ✅ **White-on-white dropdown — fixed.** The picker is an in-DOM listbox, and `color-scheme: dark` is set on `:root` so the native `<select>`s that remain in Settings follow the OS theme.
- 🟢 **`npm run package` post-extract step fails on locked-down boxes** — `winCodeSign` archive contains macOS symlinks (`libcrypto.dylib`, `libssl.dylib`) that 7-Zip needs admin to recreate on Windows. Either run `electron-builder` in `--dir` mode, or pre-extract the archive and `touch marker.file` to short-circuit the hash re-download. The unpacked `release/win-unpacked/` is unaffected and fully usable.
- 🟢 **No code signing** — `PsydeClip.exe` is unsigned, so SmartScreen warns the first time on most installs. Click *More info → Run anyway* until a real cert is wired up.
- 🟢 **Default save folder is empty** — first-launch UX asks the user to pick before any recording. This is intentional but might frustrate power users; an `~/Recordings` default is on the roadmap.

See [`todo.md`](../todo.md) for the full deep-dive.

---

## 🗺️ Roadmap

> Order is approximate; priorities may shift based on user feedback.

- [x] ~~Fix renderer crash on capture start (`bad_message.cc 263`)~~ — fixed (pre-flight source guard)
- [x] ~~Custom dropdown styling consistency across all pickers~~ — fixed (in-DOM listbox + `color-scheme: dark`)
- [ ] Real installer signed with a self-issued cert so SmartScreen stays quiet
- [ ] In-app audio meter as a flying HUD on click
- [ ] Optional mic capture via the same WASAPI helper
- [ ] "Recording pause" hotkey (don't stop, just freeze the rolling buffer)
- [ ] Per-session input gain
- [ ] Upload directly to SoundCloud / Google Drive / Discord

---

## 🧪 Verifying it works

If you're hacking on the codebase and want to verify each layer independently:

```bash
# Typecheck the whole tree (no emit)
npm run typecheck

# Build renderer + main, both go to ./dist/
npm run build

# Launch with hot-reload
npm run dev

# Unit tests for the MIDI transcription pipeline
npm test

# The same checks inside a real Electron (registerIpc + the shipped preload)
npm run test:electron

# Rebuild just the WASAPI helper (only if you edit Program.cs)
./scripts/build-loopback-helper.sh
```

The helper lives at `loopback-build/recordr-loopback.exe`. Smoke-test it on its own:

```bash
# Enumerate output devices
./loopback-build/recordr-loopback.exe list

# Capture 5 s of device X to ./capture.raw (Float32-LE stereo)
./loopback-build/recordr-loopback.exe capture "<device-id>" 48000 > capture.raw
```

## Speech to text

`src/main/transcribe/stt/`: `live.ts` owns the transcript and two worker threads (`worker.ts`), one streaming recognizer and one Whisper pass per finished phrase. `groq.ts` is the optional hosted transcript of a saved file. The renderer sends 16 kHz mono audio from `src/renderer/lib/speech-tap.ts`.

Models live in `models/` (git-ignored) and are fetched by `npm run models`, which `npm run package` runs first. Packaged builds carry them in `resources/stt-models/`.


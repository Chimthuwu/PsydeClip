<div align="center">

# 🎙️ PsydeClip

**Never miss a moment of audio.**
A system audio recorder for Windows that is always quietly capturing into memory.
Press **Save** and the last few minutes land on disk.

### [🌐 Website](https://psydeclip.pages.dev/) · [⬇️ Download](https://github.com/Chimthuwu/PsydeClip/releases/latest)

![platform](https://img.shields.io/badge/platform-Windows%2010%2B-0078D4?logo=windows&logoColor=white)
![electron](https://img.shields.io/badge/Electron-30-47848F?logo=electron&logoColor=white)
![react](https://img.shields.io/badge/React-18-61DAFB?logo=react&logoColor=black)
![typescript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![license](https://img.shields.io/badge/license-MIT-green)

<img src="marketing-site/public/shots-user/live-demo.gif" alt="PsydeClip running live, resizing and docking" width="900">

</div>

## ✨ Features

| | |
|---|---|
| 🔁 **Rolling buffer** | Keeps the last 1 minute to 1 hour in memory, ready to save |
| 🎚️ **True loopback** | Record a specific output device through WASAPI |
| 🌈 **Six live views** | Oscilloscope, spectrum, spectrogram, history, MIDI piano roll and speech |
| 💬 **Speech to text** | Live words from whatever your PC is playing, recognised on your own machine |
| 🎼 **Audio to MIDI** | Transcribe a selection with Basic Pitch |
| 🖱️ **Drag to export** | Drag a selection straight out as a WAV or MIDI file |
| 💾 **Formats** | WebM/Opus, WAV or MP3 |
| 🎨 **14 themes** | From classic terminal green to full synthwave |

## 💬 Speech to text

Turn on the **Speech** view. Rough words appear as they are spoken, and each phrase is then rewritten with punctuation once it ends.

- Runs locally with [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx): a streaming Zipformer model for the live words and Whisper base.en for the finished phrases. No account or internet connection needed.
- English only. It uses noticeably more CPU and memory, so it only runs while the Speech view is on.
- Optional: add a [Groq](https://console.groq.com) API key in Settings to also transcribe each saved recording as a whole. **This uploads the saved file to Groq.** Without a key, nothing is uploaded.

## 📸 Screenshots

<div align="center">

<img src="marketing-site/public/shots-user/aurora-grid-active.png" alt="Aurora theme recording across all five views" width="900">

*Aurora*

| Classic | Blood Red |
|:---:|:---:|
| ![Classic theme](marketing-site/public/shots-user/classic-grid-recording.png) | ![Blood Red theme](marketing-site/public/shots-user/bloodred-grid.png) |

| Kawaii | Modern: MIDI view |
|:---:|:---:|
| ![Kawaii theme](marketing-site/public/shots-user/kawaii-grid.png) | ![Modern theme MIDI view](marketing-site/public/shots-user/modern-midi.png) |

<img src="marketing-site/public/shots-user/red-midi.png" alt="Blood Red theme MIDI view" width="640">

*Blood Red: MIDI view*

<img src="marketing-site/public/shots-user/future-docked-strip.png" alt="PsydeClip docked as a thin strip across the top of a monitor" width="900">

*Future: docked as a strip across the top of the screen*

</div>

## 🚀 Getting started

1. [Download the installer](https://github.com/Chimthuwu/PsydeClip/releases/latest) and run it. It is unsigned, so Windows SmartScreen will warn you the first time: choose **More info → Run anyway**.
2. Open **Settings** and pick a folder for your recordings.
3. Choose a source or output device, press **Start**, and play something.
4. Press **Save** to keep what you just heard.

## 🛠️ Build from source

Needs [Node.js](https://nodejs.org) 18 or later.

```bash
git clone https://github.com/Chimthuwu/PsydeClip
cd PsydeClip
npm install
npm run dev
```

`npm run package` builds the Windows app into `release/`.
For speech to text in `npm run dev`, run `npm run models` once (about 500 MB to download, 220 MB kept).
How it works, the project layout and testing are covered in the [development notes](docs/DEVELOPMENT.md).

## 🧾 License

MIT, see [LICENSE](LICENSE). Copyright © 2026 Chimthuwu.

<div align="center">

Built with ❤️ in Windsor, Ontario

</div>

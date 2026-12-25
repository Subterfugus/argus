<p align="center">
  <img src="assets/jarvis-icon.svg" width="112" height="112" alt="">
</p>

<h1 align="center">Argus</h1>

<p align="center">
  A personal voice assistant for Windows and Android.<br>
  Say “Hey Argus”. It thinks with Claude, GPT, or a model on your own graphics card,<br>
  and it can act on your PC and your phone.
</p>

<p align="center">
  <a href="../../releases/latest/download/Argus-Setup.exe"><img src="assets/download-windows.svg" height="56" alt="Download for Windows"></a>
  &nbsp;
  <a href="../../releases/latest/download/Argus.apk"><img src="assets/download-android.svg" height="56" alt="Get the Android app"></a>
</p>

<p align="center">
  <sub>Windows 11, 64-bit · Android 12 or later · <a href="../../releases/latest">Release notes</a></sub>
</p>

---

Argus is an assistant that lives on your PC. You talk or type to it; it answers, remembers, reminds, looks
things up, and does things on the PC, on the web, on your phone and on the telephone. It used to be called
Jarvis: an existing install updates in place and keeps everything.

## What you need

- A PC with **Windows 11, 64-bit**, about **8 GB of memory**, and about **3 GB of free disk** (the app and its
  speech recognition take about 1 GB; the rest is room for downloads, backups and browser data).
- An **internet connection**.
- A **Claude or ChatGPT subscription** to sign in with. That's the brain.

## Optional extras

None of these is needed, and setup marks them as optional. Add any of them later from Settings → Finish
setting up.

- **The phone app** (Android 12 or later): chat and talk away from the PC, alarms, texts, approvals.
- **A natural voice:** a Google Cloud Text-to-Speech key (free for a million characters a month). Without
  one, Argus speaks with the built-in Windows voice.
- **Phone calls:** a Google Voice account, so a US number, and the free VB-CABLE audio driver.
- **Email and calendars:** Gmail or Outlook, with a one-time app registration the app walks you through.
- **Your files, news topics, money tracking.**
- **Lights:** AiDot bulbs only.
- **Saved logins:** kept in Argus, encrypted, or read from a Proton Pass vault.
- **Coding agents:** T3 Code, Claude Code or Codex on the same PC.
- **A model on this PC:** private and offline; best with a strong NVIDIA graphics card, and 8 to 26 GB of disk.
- **Another PC:** a laptop can share the main PC's brain, chats and memory.

## Install

Run `Argus-Setup.exe`. It installs for your account only (no administrator prompt) and opens a short guided
setup. The installer isn't code-signed, so Windows shows **“Windows protected your PC”**: choose **More info →
Run anyway**. When Windows Firewall asks about **Node.js JavaScript Runtime**, allow it on private networks:
that's the port your phone and other PCs connect to (encrypted, with a pinned certificate).

For the phone, download `Argus.apk` with the button above (allow *Install unknown apps* for your browser), then
on the PC open **Devices → Pair a device** and scan the code.

To update, run the new `Argus-Setup.exe` on the main PC. Paired phones and PCs then update from it.

## Before you rely on it

- **It acts on its own.** By default, when a top model such as Claude Opus is answering, Argus does most things
  without asking first, including running commands and changing or deleting files. Change that in
  Settings → Autonomy. The app says this once, the first time you open it.
- **A paired phone or PC can do what you can.** Whoever has your unlocked phone can ask Argus for anything you
  can ask at the PC, and a paired PC can change Argus's settings. Both are switches in Settings → Autonomy; a lost
  device is revoked under Devices. The app says this once, the first time you pair one.

## Privacy

Listening (the wake word and speech recognition) and memory stay on your PC. Chats use the model you choose.
Even with a local default, some tasks such as browser requests and mail triage can use cloud models.
See [which model handles each task](docs/guide/22-models.md). With a Google key, the text
of each spoken reply goes to Google Cloud Text-to-Speech, which keeps neither the text nor the audio; without one,
replies are spoken by Windows and never leave the PC. Your phone talks only to your PC, over an encrypted
connection pinned at pairing.

The full user guide is inside the app (Guide, or F1) and in [`docs/guide`](docs/guide).

---

<details>
<summary><b>For developers</b></summary>

### Repo layout

```
protocol/  wire contract shared by everything (protocol/src/index.ts)
core/      Node 24 sidecar: providers, tools, memory, voice (sherpa-onnx), setup and model downloads
desktop/   Tauri 2 + React app: tray, overlay, dashboard, setup wizard, mic and speaker I/O in Rust
android/   Kotlin + Compose app
docs/      ARCHITECTURE.md, research.md, calls.md
```

### Build

```powershell
npm --prefix core ci; npm --prefix desktop ci
npm --prefix core test                 # unit tests
npm --prefix core run bundle           # node.exe + core.mjs into desktop/src-tauri/resources/core
npm --prefix desktop run tauri build   # NSIS installer
cd android; ./gradlew testDebugUnitTest assembleRelease
```

`npm run build` at the root does all of it in order, and copies the release APK into the desktop app first
(`scripts/bundle-apk.mjs`), so a main PC can hand it to paired phones. Build the APK before the desktop
app, or set `JARVIS_SKIP_APK=1` to build without it.

Each release carries `Argus-Setup.exe` and `Argus.apk` under fixed names, so the download buttons
above always point at the latest build.

Release signing reads `%USERPROFILE%\.jarvis-keys\keystore.properties`, which is never committed.
**Back up that folder.** Without it you can't ship updates that install over the current APK.

Local model files live in `%USERPROFILE%\.jarvis-llm\`; app data and voice models live in `%APPDATA%\Argus\`
(`%APPDATA%\Jarvis\` on a PC that ran it before the rename: an old Jarvis-named folder keeps being used).
The local model download is pinned to llama.cpp `b12499` and fixed Hugging Face commits, and every file
is checked against its SHA-256.

### Local model performance (this repo's reference PC)

Qwen3.6-35B-A3B UD-IQ4_XS on an RTX 4070 Ti SUPER (16 GB) with 32 GB RAM: 83 tokens/s and 15/15
tool-calling cases, with experts offloaded to RAM (see `docs/research.md` §1b). The system+tools prefix
is snapshotted to disk, so a reload answers in about 7 s.

</details>

## Licence

Argus is under the [MIT License](LICENSE). Code and data from other projects: [third-party notices](THIRD_PARTY_NOTICES.md).

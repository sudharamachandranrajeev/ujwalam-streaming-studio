<div align="center">
  <!-- TODO: confirm logo path -->
  <h1>Ujwalam</h1>
  <h4>A local-first streaming studio for Windows: go live, record and make clips, all on your own PC.</h4>

  <p>
    <img src="https://img.shields.io/badge/status-alpha-orange" alt="Status: alpha">
    <img src="https://img.shields.io/badge/platform-Windows%2011-blue" alt="Platform: Windows 11">
    <img src="https://img.shields.io/badge/licence-GPL--3.0-green" alt="Licence: GPL-3.0">
  </p>

  <p>
    <a href="#-what-it-does">What it does</a> •
    <a href="#-get-started">Get started</a> •
    <a href="#-how-it-works">How it works</a> •
    <a href="#-faq">FAQ</a> •
    <a href="#-for-developers">For developers</a>
  </p>
</div>

Ujwalam is a streaming studio for people who stream from one Windows PC. It has an easy studio
layout, a built-in video engine (libobs), AI clipping, and scenes and effects your chat can
trigger. For example: stream to YouTube (wide and vertical), Twitch and Kick at once, press
**Save clip** when something good happens, and upload the clip to your own channel later.

It runs only on your computer. It has no server, no user accounts, no advertising and no
analytics. See [PRIVACY.md](PRIVACY.md).

> [!WARNING]
> Ujwalam is **alpha** software. Builds are made from this project folder; there is no public
> download yet. Stream keys stay in Windows Credential Manager only.

## ✨ What it does

- 🎥 **Studio with a built-in engine** – scenes, layers and capture devices on embedded libobs.
- 📡 **Many outputs at once** – one compositor feeds a shared pool of encoders, so YouTube
  (wide and a separate 9:16 vertical output), Twitch and Kick can run together. Audio is encoded
  once.
- ✂️ **Clips and moments** – **Record**, **Save clip** and **Mark moment**, with AI clipping.
- ⬆️ **Upload clips to YouTube** – as private videos on your own channel, in a free time slot.
- 💬 **Chat-driven scenes and effects** – presets are data; chat and rules never act on their own,
  they wait for one click from you.
- 🔑 **Keys stay safe** – stream keys and Google sign-in tokens live only in Windows Credential
  Manager.
- 🧰 **Easy install, update and uninstall** – a normal Windows installer, no admin rights; you
  pick the folder and your settings stay in it.
- 🚩 **New features behind switches** – off by default, and you can switch them from the control
  page while live.

## 🚀 Get started

You need Windows 10 (1809) or Windows 11, 64-bit. Node.js and the Visual C++ runtime come with
Ujwalam; you install nothing else.

1. **Download the installer.** Open the project's **Releases** page and download
   `Ujwalam-Setup-<version>.exe`.
   <!-- TODO: no Releases page exists yet. Today the file is built locally (npm run package:alpha) into out\dist. Confirm the Releases link before 1.0. -->
   Windows may show a blue **Windows protected your PC** (SmartScreen) box because the file is
   new and not signed. Click **More info**, then **Run anyway**.
2. **Double-click `Ujwalam-Setup-<version>.exe`.** It needs no admin rights. Click **Next**, pick
   the folder on **Select Destination Location** (the default is
   `%LOCALAPPDATA%\Programs\Ujwalam`), click **Next**, choose the shortcuts and whether Ujwalam
   starts with Windows, click **Install**, then **Finish**. Everything stays in the folder you
   picked: the program in its `program` folder, your settings in its `data` folder.
   Already have Ujwalam? Setup finds it and asks: **Update this install**, **Install a fresh copy
   in another folder** or **Repair this install**. For a fresh copy, **What to bring over** lets
   you tick each part of your data (settings, scenes, projects, finished clips, posting queue, AI models and
   more) and choose **Move** (fast, no extra space) or **Copy** (the old folder stays as it is).
3. **Start Ujwalam** from the **Ujwalam** shortcut (Start menu or desktop). The first start makes
   your profile file, `data\profile.local.json` in the install folder; it stays on your PC.
   **Ujwalam (practice)** opens the devices without streaming.

The full plain-steps guide is [docs/how-to.md](docs/how-to.md).

### 🐧 Linux (Arch / Omarchy)

> [!WARNING]
> The Linux build is new and has not been tested on a real laptop yet. Streaming, recording,
> scenes and overlays are in it. Global hotkeys, per-app sound, face tracking, GPU clip models
> and in-app updates are not on Linux yet; the studio says so where you would use them.

You need Arch Linux (or Omarchy, which is Arch with Hyprland), 64-bit. An NVIDIA graphics card
is used for streaming when its driver is installed.

1. **Check the NVIDIA driver** (skip this if your PC has no NVIDIA card). Open a terminal and
   run `nvidia-smi`. If it shows a table with your card's name, the driver is on (Omarchy
   installs it for you). If it says "command not found", run
   `sudo pacman -S --needed nvidia-open nvidia-utils` (for GTX 16xx, RTX and newer cards; for
   older cards see the Arch wiki page "NVIDIA"), then restart the PC and run `nvidia-smi` again.
2. **Download the package** `ujwalam-<version>-1-x86_64.pkg.tar.zst` from the project's
   **Releases** page into your **Downloads** folder.
   <!-- TODO: no Releases page exists yet. Today the file is built with packaging/linux/build-package.sh into dist/linux. -->
3. **Install it.** In a terminal, run:
   `sudo pacman -U ~/Downloads/ujwalam-<version>-1-x86_64.pkg.tar.zst`
   Type your password, then press **Y** and **Enter** when pacman asks. It also installs what
   Ujwalam needs (OBS's video engine, Qt, Node.js).
4. **Start Ujwalam** from your app launcher (on Omarchy: **Super + Space**, type `Ujwalam`,
   press **Enter**), or run `ujwalam` in a terminal. The first start makes your settings folder,
   `~/.local/share/ujwalam`.
5. **Screen capture:** the first time you add a screen or window layer, a picker opens. Choose
   the screen or window and click **Share**.
6. **If something goes wrong,** run `ujwalam diag` in a terminal. It makes a zip in
   `~/.local/share/ujwalam/diag`. Send that zip; it holds no stream keys.

Stream keys are kept in your desktop keyring (GNOME Keyring or KWallet), never in a file. If the
studio says the keyring is locked, log out and in again, or install `gnome-keyring`.

## ⬆️ Updating

Run the newer `Ujwalam-Setup-<version>.exe`: it installs into the same folder, replaces the
program files in place (nothing of the older version is left behind) and keeps your `data`
folder. When you installed from the project's build folder, the top bar shows **Update
available: <version>** for a newer installer there. One click runs it: Ujwalam closes, updates and
opens again by itself. While you are live or recording it refuses and says why: stop first, then
click again. The studio checks when it starts and when you click **More > Check for updates**. It
does not check in the background.

- **Repair:** run the same installer again and choose **Repair this install**. Your data is not
  touched.
- **Go back a version:** run the older `Ujwalam-Setup-<version>.exe` (1.0.4 or newer) from the
  build folder into the same folder. Your `data` folder is kept.
- **Uninstall:** Windows **Settings > Apps > Installed apps > Ujwalam > Uninstall**. It asks
  what to do with your data: **Keep all my data (recommended)**, or **Remove the data I tick
  below** (only the parts you tick). Stream keys stay in Windows Credential Manager (entries
  named `Ujwalam/...`); remove them there by hand if you want.
- **Linux:** update with `sudo pacman -U` and the newer package file; your
  `~/.local/share/ujwalam` folder is kept. Uninstall with `sudo pacman -R ujwalam`; it removes
  every program file and leaves your data folder (delete it yourself if you want it gone).

## 🧩 How it works

```mermaid
flowchart LR
  C[Capture devices, scenes] --> X[Compositor]
  X --> E[Encoder pool]
  E --> D[Delivery pool]
  D --> Y[YouTube H / YouTube V]
  D --> T[Twitch]
  D --> K[Kick]
  D --> R[Recordings and clips]
```

- Outputs go compositor → encoder pool → delivery pool. Sinks never own encoders.
- Platform limits live in `data/platforms/*.json` with their source and checked date.
- The studio UI talks to local services; the video engine is the libobs host (`app/host/`).

## ❓ FAQ

<details>
<summary><b>Windows says "Windows protected your PC". Is it safe?</b></summary>

The file is new and not widely downloaded yet, so SmartScreen warns. Click **More info**, then
**Run anyway**.
</details>

<details>
<summary><b>Does Ujwalam send my data anywhere?</b></summary>

No. It has no server and no analytics. It talks only to the streaming platforms you set up, and
to YouTube when you upload a clip. See [PRIVACY.md](PRIVACY.md).
</details>

<details>
<summary><b>Can I update while I am live?</b></summary>

The studio's **Update available** button refuses while you are live or recording. Stop first,
then click again.
</details>

## 🛠 For developers

Node.js 22.13+ services and tools, a C++ libobs host, a studio app and a setup program.

| Path | What is in it |
| --- | --- |
| `app/host/` | The libobs video engine host (`ujwalam-host.exe`) |
| `app/studio/` | The studio app (`ujwalam-studio.exe`) |
| `tools/package/ujwalam.iss` | The Windows installer (Inno Setup 6, compiler in the gitignored `.vendor\innosetup`) |
| `app/setup/` | The old setup program of 1.0.1 and older |
| `services/` | Local services, including the studio UI launcher |
| `registry/`, `data/` | Presets, manifests and platform limits |
| `tools/` | CI, lint, packaging, diagnostics, soak and bench tools |
| `tests/` | Tests |
| `docs/` | Build plan, ADRs, procedures, evidence and [how-to](docs/how-to.md) |

```sh
npm run ci              # full checks
npm run lint
npm run studio          # start the studio from the source
npm run build:host
npm run build:studio
npm run build:setup
npm run package:alpha   # out\dist\Ujwalam-Setup-<version>.exe and the package zip
npm run test:host
packaging/linux/build-package.sh   # Linux: dist/linux/ujwalam-<version>-1-x86_64.pkg.tar.zst (run on Arch, not as root)
```

The Linux port (Arch, D529) builds the host and studio against the system `obs-studio` and
`qt6` packages; the plan is [docs/plan/2026-12-13-linux-arch-port.md](docs/plan/2026-12-13-linux-arch-port.md).

Tests run headless (`UJWALAM_HEADLESS=1`). Project rules for every agent are in
[AGENTS.md](AGENTS.md). Third-party notices: [docs/third-party-notices.md](docs/third-party-notices.md).

## Licence

GPL-3.0-or-later. See [LICENSE](LICENSE) and [docs/third-party-notices.md](docs/third-party-notices.md).

# Linux port: Arch Linux / Omarchy (D529)

Date: 2026-12-13. Approved by the user on 2026-12-13 ("stream studio first"). Branch `feat/linux-arch`.

## Goal

A first Linux build of the studio for one laptop running Arch Linux with Omarchy (Hyprland on Wayland, PipeWire):
studio window, scenes, overlays, NVENC streaming and recording, PipeWire sound. It ships as an Arch package
(`ujwalam-<version>-x86_64.pkg.tar.zst`) installed with `sudo pacman -U`. Windows behaviour stays the same: every
Linux change sits in a Linux-only file or behind one `#ifdef` / one `process.platform` check per concern.

Target laptop: Acer Aspire 7 A715-41G. Ryzen 5 3550H (4 cores, 8 threads), 8 GB DDR4, GTX 1650 Ti 4 GB (Turing
NVENC, proprietary nvidia driver), 1920x1080 panel, AMD Vega 8 integrated GPU drives the panel (NVIDIA PRIME offload).

## Build setup

- Arch in WSL (distro `ujwalam-arch`, disk in `.wsl/arch`, gitignored). Packages come only from the official Arch
  repos (pacman). Nothing is installed on Windows.
- libobs: the Arch `obs-studio` package (33.0.3; it includes obs-browser/CEF, obs-nvenc, linux-pipewire, linux-v4l2,
  linux-pulseaudio). The Windows build pins OBS 32.1.2 (vendored runtime). The host compiles against both; the gap is
  listed under risks.
- Qt: the Arch `qt6-*` packages (6.12). Windows ships Qt 6.8.3 next to the exe.
- Build: `cmake -G Ninja` into `~/build` inside WSL (never on /mnt/c), `nice -n 19`, `-j2`.

## Windows part -> Linux equivalent

| Concern | Windows | Linux (this port) | Where |
|---|---|---|---|
| Win32 types and calls the shared files use | windows.h | `compat_win32.h` (small shim: HANDLE, events, Sleep, wide strings) | app/host/src |
| libobs ids | dshow, wasapi, gdiplus text, monitor/window capture, d3d11 | v4l2_input, pulse_input/output_capture, text_ft2_source_v2, pipewire screen/window capture, libobs-opengl | platform_ids.h |
| Graphics start | D3D11, HWND previews | OpenGL through EGL on X11 (XWayland); previews are X11 child windows of the studio's preview slot | obs_runtime.cpp, preview.cpp |
| Studio window platform | qwindows | Qt xcb (forced, so the host's X11 previews can be children of the studio window) | app/studio/src/main.cpp |
| RPC socket and token | Winsock, BCrypt | POSIX sockets (SOCK_CLOEXEC), OpenSSL EVP SHA-256, getrandom | rpc_server.cpp |
| Discovery file (host.json, token inside) | owner-only ACL | O_EXCL/O_NOFOLLOW temp file, mode 0600, owner check, fsync, rename | discovery_linux.cpp |
| Stream keys | Windows Credential Manager | Secret Service keyring (libsecret; GNOME Keyring or KWallet), attributes app=ujwalam, target=<name>. Never in files | stream_keys_linux.cpp, credential.mjs |
| Crash reports | SEH + minidump-free text report | sigaction on SEGV/BUS/FPE/ILL/ABRT, alternate stack, 0600 text report, module+offset only | crash_linux.cpp |
| Shutdown signals | console ctrl handler | sigwait thread for SIGINT/SIGTERM/SIGHUP, SIGPIPE ignored | host main.cpp |
| Device change watch | RegisterDeviceNotification | inotify on /dev | device_watch.cpp |
| Device lists | DirectShow / WASAPI enumeration | the obs source property lists, sysfs names for video | devices.cpp |
| Overlay child process | CreateProcess + job object | pipe2 + fork/execve, PR_SET_PDEATHSIG, own process group | overlay.cpp |
| Process stats, GPU stats | PSAPI, NVML DLL | /proc, libnvidia-ml.so.1 through dlopen | stats.cpp |
| Global hotkeys | RegisterHotKey | not built: Hyprland binds keys itself; the studio shows a plain message | hotkeys.cpp |
| Per-app sound capture | wasapi_process_output_capture | not in the stock plugins: plain message | audio_tools.cpp |
| Face AI worker | DirectML Python worker | off (GPU AI stays off on Linux) | face.cpp, launch.mjs |
| Panic -> event-core system pipe | named pipe | not built: returns "not-on-linux" | panic.cpp |
| Exe names | `*.exe` | no extension | config.mjs, launch.mjs, studio build.mjs, run-installed.mjs |
| Worker Python | .venv-gpu / .venv / bundled runtime\python | `.venv/bin/python` only (CPU models) | services/common/worker-python.mjs |
| Process list (readiness) | tasklist | /proc | readiness.mjs |
| Open browser | rundll32 / cmd start | /usr/bin/xdg-open | platform-connect, posting/cli, launch |
| Clipboard | clip.exe | /usr/bin/wl-copy | posting/youtube-posts.mjs |
| Zip unpack | System32 tar.exe | /usr/bin/bsdtar | studio-ui/downloads.mjs |
| GPU choice | NvOptimus export | PRIME offload variables in the `ujwalam` launcher script | packaging/linux |
| Installer, updates | Inno Setup, in-app update | pacman package; updates by installing the newer package | packaging/linux |
| Data folder | install root `data\` | `~/.local/share/ujwalam` (XDG_DATA_HOME) | launcher script |

## Deferred (shows a plain message, never a crash)

- Global hotkeys (use Hyprland `bind` lines for now), per-app sound capture, face tracking and avatar (GPU AI),
  the GPU clip models (DirectML), the in-app updater and service swap (LU1-LU8), OBS plugin installs from the
  studio (they are Windows builds), the panic message to the event core, the early studio start, Streamer.bot and
  Speaker.bot management (Windows apps), HAGS and Windows GPU preference checks, bundled ffmpeg and Python.
- Clips: the clip maker needs a CPU `.venv` (small models only). The package does not create it yet; the studio says
  "Clips can't be made on this PC yet" with the reason.

## Hardware budget (Acer A715-41G)

- **GPU:** GTX 1650 Ti, 4 GB VRAM, one Turing NVENC engine. YouTube H at 1080p60 NVENC is fine. Encoder sessions
  are probed at runtime (never hardcoded).
- **H + V at once:** two canvases and two encodes on one small GPU. Default V to 1080x1920 at 30 fps when both run;
  H stays 1080p60. If the GPU stays above 85 % or frames drop, drop V to 720x1280.
- **Bitrates (Linux defaults):** H 1080p60 at 9000 kbps (YouTube accepts 4500-9000 for 1080p60 H.264); V 1080x1920
  at 30 fps, 6000 kbps; Twitch/Kick rung 1080p60 6000 kbps CBR only when that platform is on. No 1440p or 2160p
  presets on this laptop.
- **CPU:** 4 cores. No x264 fallback while streaming two outputs (x264 at 1080p60 would take all cores); x264 is only
  for a single 720p output when NVENC is missing.
- **RAM ceiling: 8 GB total.** Budget: Hyprland and the desktop about 1 GB, host up to 1.5 GB (it measures about
  1 GB on Windows with overlays), studio about 0.5 GB, Node services about 0.5 GB, browser layers (CEF) about 1 GB.
  That leaves about 3 GB for the game or the browser. The clip maker runs only after the stream (one model at a time).
  Close a web browser before going live.
- **Thermals:** a laptop: keep it on power, use the performance profile.

## Risks and checks on the laptop (UNVERIFIED until the user's log)

- OBS 33 (system) vs 32.1.2 (Windows pin): settings names may differ. The host already falls back to x264 when an
  NVENC id is missing; the Windows obs-nvenc patch (destroy order, upstream commit of 2026-02-10) is expected to be in
  33.x already.
- NVENC texture ids (`obs_nvenc_h264_tex`) on Linux need the nvidia driver's CUDA/OpenGL interop.
- Wayland screen capture goes through the xdg-desktop-portal picker (Hyprland: xdg-desktop-portal-hyprland).
- The studio and the previews run through XWayland (Qt xcb). Hyprland scaling may blur them at fractional scale.
- Capture cards over v4l2 and sound over PipeWire's pulse server.
- The keyring must be unlocked (GNOME Keyring through Omarchy's login, or KWallet).

## Steps

1. Port host and studio behind platform files (done in this branch).
2. Node services: platform checks where they spawn Windows tools (done for the paths the studio uses).
3. Build in Arch WSL, run the host headless under Xvfb. (2026-12-13: both configured in the WSL distro; the compile
   and the Xvfb run are open, see the evidence file.)
4. Package: PKGBUILD in `packaging/linux/`, built into `dist/` (gitignored). (Written; the staging step passes on
   Windows with stand-in programs; makepkg itself is UNVERIFIED.)
5. CI: an Arch container job builds host and studio and runs the platform-neutral Node tests. (Written in
   `.github/workflows/ci.yml`, job `linux`; never run, UNVERIFIED.)
6. README "Linux (Arch / Omarchy)" section, evidence file `docs/evidence/2026-12-14-linux-arch-build.md`. (Done.)

Not built yet from this plan: the laptop bitrate defaults above (H 1080p60 9000 kbps, V 1080x1920 30 fps) are a
budget only; no Linux-specific preset exists yet.

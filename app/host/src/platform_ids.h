// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: libobs ids that differ between Windows and Linux (Linux port, D529). One place, so the shared code
// names a camera, a microphone or a text layer without knowing the platform. The Windows values are the ones the host
// always used; the Linux values are the plugins of the Arch obs-studio package (linux-v4l2, linux-pulseaudio,
// text-freetype2, linux-pipewire, libobs-opengl).
#pragma once

namespace platids {

#ifdef _WIN32
constexpr const char *kCamera = "dshow_input";              // win-dshow: capture cards and cameras
constexpr const char *kCameraDeviceKey = "video_device_id"; // its device setting
constexpr const char *kMic = "wasapi_input_capture";        // win-wasapi
constexpr const char *kSpeaker = "wasapi_output_capture";
constexpr const char *kAppAudio = "wasapi_process_output_capture"; // one app's sound
constexpr const char *kText = "text_gdiplus_v3";
constexpr const char *kScreen = "monitor_capture";
constexpr const char *kWindow = "window_capture";
constexpr const char *kGraphicsModule = "libobs-d3d11";
constexpr bool kLinux = false;
#else
constexpr const char *kCamera = "v4l2_input";         // linux-v4l2 (Video4Linux2: USB capture cards, webcams)
constexpr const char *kCameraDeviceKey = "device_id"; // a /dev/video* path (stable /dev/v4l/by-id link when present)
constexpr const char *kMic = "pulse_input_capture";   // linux-pulseaudio (PipeWire's pulse server on Omarchy)
constexpr const char *kSpeaker = "pulse_output_capture";
constexpr const char *kAppAudio = ""; // no per-app capture in the stock Linux plugins: the layer shows a message
constexpr const char *kText = "text_ft2_source_v2";
constexpr const char *kScreen = "pipewire-screen-capture-source"; // xdg-desktop-portal ScreenCast (picker dialog)
constexpr const char *kWindow = "pipewire-window-capture-source";
constexpr const char *kGraphicsModule = "libobs-opengl";
constexpr bool kLinux = true;
#endif

// The sentence a layer or tool shows when a Windows-only feature is asked for on Linux.
constexpr const char *kLinuxLater = "is not available on Linux yet";

} // namespace platids

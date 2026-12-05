// SPDX-License-Identifier: GPL-3.0-or-later
// ujwalam-host: health numbers for host.status. libobs render stats, process CPU and memory, and NVIDIA GPU /
// NVENC load through NVML (nvml.dll from System32, loaded at runtime; absent = fields null, never an error).
// Also reads (never writes) the Windows per-app graphics preference for the host exe.
#pragma once

#include "json.h"

#include <string>
#include <vector>

namespace stats {

void init();     // loads NVML if present and starts the sampler thread (D488 review); call after obs_startup
void shutdown(); // stops the sampler (waits at most 3 s), then nvmlShutdown

// {fps, targetFps, avgFrameTimeMs, renderLagged, renderTotal, encodeSkipped, encodeTotal}
json::Value render();
// Process CPU percent of the whole machine (os_cpu_usage_info), 0..100. -1 before the first sample.
double cpu_pct();
// {workingSetMB, privateMB}
json::Value memory();
// {available, index, name, gpuPct, memPct, encoderPct, encoderSessions, encoderAvgFps, encoderAvgLatencyUs,
//  memUsedMB, memTotalMB}. NVML device 0 (the only NVIDIA GPU on this machine; multi-GPU mapping UNVERIFIED).
// The cached answer of the NVML sampler thread (one sample a second; after an NVML failure {available: false} and a
// device setup retry with a 1 s .. 60 s backoff). Never calls NVML on the caller's thread.
json::Value gpu();
// NVENC sessions open on the GPU right now (all processes), -1 if NVML is unavailable.
int encoder_sessions();

// HKCU\Software\Microsoft\DirectX\UserGpuPreferences value for exe_path (read only).
// {exe, set, value, gpuPreference: 0 default | 1 power saving | 2 high performance | null}
json::Value gpu_preference(const std::wstring &exe_path);

// D488 e (per-stream load log): CPU time and memory of the running processes whose exe name (lower case, e.g.
// "node.exe") is in `names`. One Toolhelp snapshot, then GetProcessTimes / GetProcessMemoryInfo on the matches only;
// nothing is started or changed. {cpus, tookUs, processes: [{name, pid, ppid, startMs, cpuMs, wsMB, privateMB}]};
// a process that cannot be opened has only name, pid and ppid. At most 512 matches.
json::Value processes(const std::vector<std::string> &names);

// D488 f: Hardware-accelerated GPU scheduling, read (never written) from
// HKLM\SYSTEM\CurrentControlSet\Control\GraphicsDrivers HwSchMode: 2 = on, 1 = off.
// {state: "on" | "off" | "unset" | "unknown", value: number | null}
json::Value hags();

} // namespace stats

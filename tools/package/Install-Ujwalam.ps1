# SPDX-License-Identifier: GPL-3.0-or-later
<#
.SYNOPSIS
  Installs an unzipped Ujwalam build (a release or an alpha) for the current user (no admin rights), or rolls back to the previous one.

.DESCRIPTION
  Run from the unzipped folder:  powershell -ExecutionPolicy Bypass -File .\Install-Ujwalam.ps1
  1. Builds since 2026-11-19 carry Node.js, Python, ffmpeg and the Visual C++ runtime DLLs (release.json "runtime"):
     nothing on the PC is checked for those. Older builds: checks Node.js (release.json nodeMin, on PATH) and the
     Microsoft Visual C++ 2015-2022 x64 runtime (registry read); if one is missing it reports it and stops. It never
     installs anything system-wide.
  2. Verifies every file against SHA256SUMS.txt (missing, changed or extra files stop the install).
  3. Copies the build to <InstallRoot>\<version> (default %LOCALAPPDATA%\Ujwalam), verifies the copy again, then
     points current.txt at it; the version it replaces is kept and named in previous.txt.
  4. Copies ujwalam-start.exe and Ujwalam.cmd to <InstallRoot> (both run the version in current.txt) and creates
     Start-menu and desktop shortcuts to ujwalam-start.exe, which starts Ujwalam with no console window and writes the
     launcher's output to <InstallRoot>\data\core\logs\launcher-*.log (D191; Ujwalam.cmd stays for a terminal).
     User data stays in <InstallRoot>\data and is never touched.
  -Rollback swaps current.txt and previous.txt (both folders must exist). Nothing is ever deleted.

  Live install (LU6, D349): when a program under <InstallRoot> is running (found by its path, never by its name), the
  install never replaces a file the running copy uses. The new version goes into its own folder next to the running
  one; current.txt points the next start at it; a top-level launcher file that is in use is kept. Then the new version
  is handed to the running Ujwalam's update queue (only when its service-swap feature flag is on): nothing live ->
  the services are updated at once; live -> each service waits for one click on Apply now and the video engine (host)
  is staged for the stop. Without the flag, the new version runs from the next start.

.PARAMETER InstallRoot   Default %LOCALAPPDATA%\Ujwalam.
.PARAMETER Rollback      Switch back to the previous version.
.PARAMETER Force         Reinstall a version that is already installed (the old folder is renamed, not deleted). With
                         -Rollback: switch even when the settings backup of that update is missing (settings stay).
.PARAMETER NoShortcuts   Skip the shortcuts.
.PARAMETER StartMenuDir  Default: the user's Start menu Programs folder.
.PARAMETER DesktopDir    Default: the user's desktop.
.PARAMETER ClipsWhenRecording  Clips after a recording: ask (ask each time), after (make clips when it stops),
                         while (find moments while recording, edit them into clips when it stops) or off.
.PARAMETER ClipsWhenLive       The same for a live stream.
.PARAMETER RecordingsFolder    Where recordings are saved ('' = the default). Used from the next start.
.PARAMETER ClipsFolder         Where finished clips are saved ('' = the default).
.PARAMETER ClipMaker           Developer override: a checkout that holds services\clip and its Python venv, used instead
                         of the build's own clip maker and bundled Python; written to data\ujwalam.json as clipRoot
                         ('' removes it, so the installed build's own clip maker is used again).
.PARAMETER SettingsOnly  Only apply the settings above; install nothing.
  The settings are the same ones as Settings in the studio window (data\core\settings.json, D284). Only the settings
  you pass are changed; everything else in the data folder is left as it is.
.PARAMETER UpdateFolder  The build folder the studio looks in for a newer package ("Update available"); written to
                         data\ujwalam.json as updateFolder ('' removes it). Ujwalam-Setup.exe passes its own folder.
.PARAMETER Repair        Same version as installed: check its files against SHA256SUMS.txt; when they match only the
                         launcher files and shortcuts are put back, otherwise the version is reinstalled (as -Force).
.PARAMETER Uninstall     Remove the program: every version folder, the launcher files, the pointers and the shortcuts.
                         Your data folder (settings, projects, recordings, clips) is kept unless -DeleteData is given.
                         Refused while Ujwalam runs. Folders this installer did not make are left in place.
.PARAMETER DeleteData    With -Uninstall: also delete <InstallRoot>\data. Stream keys in Windows Credential Manager are
                         never touched.
.PARAMETER AdoptPackage  Used by Ujwalam-Setup.exe: the unzipped build sits in <InstallRoot>\.setup-*\ and is moved into
                         place after its checksums pass, instead of being copied a second time.
.PARAMETER TaskbarPinDir Default: the user's pinned taskbar folder (...\Quick Launch\User Pinned\TaskBar). A pinned
                         shortcut there that points at <InstallRoot>\ujwalam-start.exe gets the taskbar id; nothing else
                         is changed. Tests pass a temporary folder.
.PARAMETER NoHandOver    Live install: do not hand the new version to the running Ujwalam; it runs from the next start
                         (the studio's Update button uses this).

  Settings safety (2026-11-18): before an install changes an existing install, a backup of the settings and project
  files (not media) is taken with tools\package\settings-backup.mjs into data\backups\settings\ (the newest 10 are
  kept, and always the one a rollback of the current version needs); without it the install stops before
  current.txt changes. -Rollback puts the backup from that update back, all or nothing (the newer files are kept in a
  before-rollback backup first, which a later -Rollback back to the newer version restores). It is refused while
  Ujwalam runs, and refused when that backup is missing or damaged (-Rollback -Force switches the version anyway and
  leaves the current settings as they are). The data folder is UJWALAM_DATA_ROOT when set (as for the launcher), else
  <InstallRoot>\data.

  One at a time (Codex review 2026-11-18): an install, repair, rollback or uninstall holds <InstallRoot>\install.lock
  while it works. A second one stops (14), and Ujwalam does not start until it is done (the launcher says so). The
  lock goes away by itself when this script ends, even when it is killed.

  Exit codes: 0 done, 2 bad arguments or no package, 4 already installed (or running), 5 no previous version,
  6 prerequisites missing, 7 checksum problem, 8 cannot list running programs, 10 a file could not be replaced,
  11 uninstall refused (Ujwalam runs), 12 rollback refused (Ujwalam runs), 13 settings backup or restore failed (or
  no backup for a rollback), 14 another install is running.
#>
[CmdletBinding()]
param(
  [string]$InstallRoot,
  [switch]$Rollback,
  [switch]$Force,
  [switch]$NoShortcuts,
  [string]$StartMenuDir,
  [string]$DesktopDir,
  [ValidateSet('ask', 'after', 'while', 'off')][string]$ClipsWhenRecording,
  [ValidateSet('ask', 'after', 'while', 'off')][string]$ClipsWhenLive,
  [string]$RecordingsFolder,
  [string]$ClipsFolder,
  [string]$ClipMaker,
  [switch]$SettingsOnly,
  [string]$UpdateFolder,
  [switch]$Repair,
  [switch]$Uninstall,
  [switch]$DeleteData,
  [switch]$AdoptPackage,
  [switch]$NoHandOver,
  [string]$TaskbarPinDir
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# The default shortcut is the LIVE start (user, 2026-11-11, D354; was D281's separate LIVE shortcut): it configures
# the stream targets (keys from Windows Credential Manager); nothing goes live until the user clicks Start stream.
$ShortcutName = 'Ujwalam (alpha).lnk'
# Practice start: no stream targets, Start stream refused (the old default).
$PracticeShortcutName = 'Ujwalam (alpha, practice).lnk'
# Shortcut from earlier installs, replaced by the default one.
$OldLiveShortcutName = 'Ujwalam (alpha, LIVE).lnk'
# Start menu only (2026-11-18): Ujwalam-Setup.exe in the install root: update, repair, roll back, uninstall.
$SetupShortcutName = 'Ujwalam setup (update, repair, uninstall).lnk'
# The taskbar id (System.AppUserModel.ID, 2026-11-19, docs/evidence/2026-11-19-taskbar-grouping.md). The studio and the
# host set the same id on their windows, so the running app shares the pinned shortcut's taskbar button. Must match
# taskbarid::kId in app/studio/src/taskbar_id.h and kAppUserModelId in app/host/src/main.cpp (tests/taskbar-id.test.mjs).
# The live and practice shortcuts share it (same app); the setup shortcut has none (a different tool).
$AppUserModelId = 'Ujwalam.Studio'

function Say([string]$m) { Write-Host "[install] $m" }
function Fail([string]$m, [int]$code) { Write-Host "[install] STOP: $m"; exit $code }

if (-not $InstallRoot) {
  if (-not $env:LOCALAPPDATA) { Fail 'LOCALAPPDATA is not set; pass -InstallRoot' 2 }
  $InstallRoot = Join-Path $env:LOCALAPPDATA 'Ujwalam'
}
$InstallRoot = [System.IO.Path]::GetFullPath($InstallRoot)
$currentFile = Join-Path $InstallRoot 'current.txt'
$previousFile = Join-Path $InstallRoot 'previous.txt'
# The data folder, resolved as the launcher does (tools\package\run-installed.mjs dataRootFrom): UJWALAM_DATA_ROOT when
# set; else <InstallRoot>\data (for the default install root that is the launcher's %LOCALAPPDATA%\Ujwalam\data).
$dataRoot = if ($env:UJWALAM_DATA_ROOT) { [System.IO.Path]::GetFullPath($env:UJWALAM_DATA_ROOT) } else { Join-Path $InstallRoot 'data' }

# One install, repair, rollback or uninstall at a time, and no Ujwalam start meanwhile (run-installed.mjs refuses while
# the file is held). Held open with no sharing for the rest of this script; delete-on-close removes it when the process
# ends in any way.
$script:installLock = $null
function Lock-Install {
  New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null
  $f = Join-Path $InstallRoot 'install.lock'
  try {
    $script:installLock = New-Object System.IO.FileStream($f, [System.IO.FileMode]::OpenOrCreate, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None, 4096, [System.IO.FileOptions]::DeleteOnClose)
  } catch { Fail "another Ujwalam setup (install, update, repair, roll back or uninstall) is working in $InstallRoot; wait for it to finish, then try again. Nothing was changed." 14 }
  $b = [System.Text.Encoding]::ASCII.GetBytes("$PID`r`n")
  $script:installLock.Write($b, 0, $b.Length)
  $script:installLock.Flush()
}
function Unlock-Install { if ($script:installLock) { $script:installLock.Dispose(); $script:installLock = $null } }

function Read-Pointer([string]$f) {
  if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { return $null }
  $v = (Get-Content -LiteralPath $f -TotalCount 1)
  if ($null -eq $v) { return $null }
  $v = $v.Trim()
  if ($v -cnotmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-alpha\.[0-9]{1,6})?$') { return $null }
  return $v
}
# 1.0 plan Phase 7: "X.Y.Z" is a release (from 1.0.0 on), "X.Y.Z-alpha.N" an alpha (services/common/version.mjs).
function Test-Release([string]$v) { return [bool]($v -and $v -cmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}$') }
# A version as a [System.Version] that sorts like cmpVersion (a release after every alpha of the same X.Y.Z); $null
# when it is not a version.
function Get-VerKey([string]$v) {
  if (-not $v -or $v -cnotmatch '^([0-9]{1,6})\.([0-9]{1,6})\.([0-9]{1,6})(-alpha\.([0-9]{1,6}))?$') { return $null }
  $n = if ($Matches.ContainsKey(5)) { [int]$Matches[5] } else { [int]::MaxValue }
  return [System.Version]::new([int]$Matches[1], [int]$Matches[2], [int]$Matches[3], $n)
}

function Write-Pointer([string]$f, [string]$v) {
  $tmp = "$f.partial"
  [System.IO.File]::WriteAllText($tmp, "$v`r`n", (New-Object System.Text.UTF8Encoding $false))
  Move-Item -LiteralPath $tmp -Destination $f -Force
}

# ---- running install (LU6, D349) -----------------------------------------------------------------------------------
# Processes whose program or command line lies under $dir (the install guard by path: never by process name, which
# would also catch test or development copies elsewhere). System.Management, not Get-CimInstance: the CIM module can
# fail to load in Windows PowerShell 5.1 started from pwsh 7 (inherited PSModulePath).
# Paths are compared after Norm-Path: '/' read as '\', repeated separators as one (a command line may name the install
# as C:/Users/.../Ujwalam/... or with escaped backslashes); always case-insensitive (Codex review of D349).
function Norm-Path([string]$s) {
  if (-not $s) { return '' }
  return [regex]::Replace($s.Replace('/', '\'), '(?<=.)\\{2,}', '\')
}
# Every running process (one WMI query). Its own function so tests/package-alpha.test.mjs can stand in for it.
function Get-ProcessTable {
  $q = New-Object System.Management.ManagementObjectSearcher('SELECT ProcessId, ParentProcessId, Name, ExecutablePath, CommandLine FROM Win32_Process')
  return @($q.Get())
}
# True when an error is WMI's "Call cancelled" (WBEM_E_CALL_CANCELLED, HRESULT 0x80041032 = -2147217358 as Int32),
# anywhere in its inner-exception chain (PowerShell wraps a .NET method's exception).
function Test-WmiCancelled($ex) {
  for ($e = $ex; $null -ne $e; $e = $e.InnerException) {
    if ($e.HResult -eq -2147217358) { return $true }
    if ($e -is [System.Management.ManagementException] -and [int]$e.ErrorCode -eq -2147217358) { return $true }
    if ($e.Message -match '^Call cancell?ed') { return $true }
  }
  return $false
}
# The program that started this installer (Ujwalam-Setup.exe, whose command line names the install folder, or a
# terminal) is never "Ujwalam running": only this process's own parent is left out, so the studio that started
# Ujwalam-Setup.exe still counts.
function Get-RunningUnder([string]$dir) {
  $d = Norm-Path ([System.IO.Path]::GetFullPath($dir).TrimEnd('\') + '\')
  $found = @()
  try {
    Add-Type -AssemblyName System.Management
    # Under load the WMI provider can cancel the enumeration ("Call cancelled", WBEM_E_CALL_CANCELLED; seen in a full CI
    # run 2026-12-12, D530). That one error is a transient refusal, not an answer: the query is tried again up to 5
    # times, 500 ms apart. Any other error, or a cancel on the 5th try, stops the install at once (exit 8 below; fail
    # closed: never install without knowing what runs).
    $all = $null
    for ($try = 1; $try -le 5; $try++) {
      try {
        $all = @(Get-ProcessTable)
        break
      } catch {
        if ($try -eq 5 -or -not (Test-WmiCancelled $_.Exception)) { throw }
        Start-Sleep -Milliseconds 500
      }
    }
    $parent = -1
    foreach ($p in $all) { if ([int]$p['ProcessId'] -eq $PID) { $parent = [int]$p['ParentProcessId'] } }
    foreach ($p in $all) {
      $id = [int]$p['ProcessId']
      if ($id -eq $PID -or $id -eq $parent) { continue }
      $exe = Norm-Path ([string]$p['ExecutablePath']); $cmd = Norm-Path ([string]$p['CommandLine'])
      if ($exe.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) -or $cmd.IndexOf($d, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
        $found += [pscustomobject]@{ Id = $id; Name = [string]$p['Name']; Exe = $exe; Cmd = $cmd }
      }
    }
  } catch { Fail "could not list running programs to check whether Ujwalam runs ($($_.Exception.Message)); nothing was installed" 8 }
  return $found
}

# A top-level file is in use when a running program is that file or names it on its command line; a folder (ending in
# '\') when a running program lies under it or names a path under it.
function Test-InUse($procs, [string]$file) {
  $file = Norm-Path $file
  foreach ($p in $procs) {
    if ($p.Exe -and ($p.Exe -ieq $file)) { return $true }
    if ($file.EndsWith('\') -and $p.Exe -and $p.Exe.StartsWith($file, [StringComparison]::OrdinalIgnoreCase)) { return $true }
    if ($p.Cmd -and $p.Cmd.IndexOf($file, [StringComparison]::OrdinalIgnoreCase) -ge 0) { return $true }
  }
  return $false
}

function Get-Sha256([string]$f) {
  $fs = [System.IO.File]::OpenRead($f)
  try { return ([System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($fs)) -replace '-', '').ToLowerInvariant() } finally { $fs.Dispose() }
}

# Hands the installed new version to the running launcher (services/supervisor/install-channel.mjs): one JSON line out,
# one back. $null when there is no channel (flag off, an older version, or Ujwalam is just closing).
function Send-LiveInstall([string]$root, [int]$timeoutMs) {
  $chanFile = Join-Path $dataRoot 'core\live\install-channel.json'
  if (-not (Test-Path -LiteralPath $chanFile -PathType Leaf)) { return $null }
  try { $ch = Get-Content -LiteralPath $chanFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { return $null }
  if ($ch.v -ne 1 -or [string]$ch.pipe -notmatch '^ujwalam-install-[0-9a-f]{32}$' -or [string]$ch.token -notmatch '^[0-9a-f]{64}$') { return $null }
  $pipe = New-Object System.IO.Pipes.NamedPipeClientStream('.', [string]$ch.pipe, [System.IO.Pipes.PipeDirection]::InOut)
  try {
    try { $pipe.Connect(5000) } catch { return $null }
    $enc = New-Object System.Text.UTF8Encoding $false
    $w = New-Object System.IO.StreamWriter($pipe, $enc)
    $w.AutoFlush = $true
    $r = New-Object System.IO.StreamReader($pipe, $enc)
    $w.WriteLine((@{ t = 'ujwalam-install'; token = [string]$ch.token; root = $root } | ConvertTo-Json -Compress))
    $task = $r.ReadLineAsync()
    if (-not $task.Wait($timeoutMs)) { return [pscustomobject]@{ ok = $false; reason = 'the running Ujwalam did not answer in time' } }
    if (-not $task.Result) { return [pscustomobject]@{ ok = $false; reason = 'the running Ujwalam closed the connection' } }
    return ($task.Result | ConvertFrom-Json)
  } catch { return [pscustomobject]@{ ok = $false; reason = $_.Exception.Message } } finally { $pipe.Dispose() }
}

# ---- rollback ------------------------------------------------------------------------------------------------------
# ---- settings (D284) ------------------------------------------------------------------------------------------------
function Read-JsonFile([string]$f) {
  $h = [ordered]@{}
  if (Test-Path -LiteralPath $f) {
    $o = Get-Content -LiteralPath $f -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = $p.Value }
  }
  return $h
}
function Write-JsonFile([string]$f, $h) {
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $f) | Out-Null
  $tmp = "$f.tmp"
  [IO.File]::WriteAllText($tmp, ($h | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding($false)))
  Move-Item -LiteralPath $tmp -Destination $f -Force
}
function Test-Folder([string]$name, [string]$dir) {
  if ($dir -eq '') { return }
  if (-not [IO.Path]::IsPathRooted($dir) -or $dir.StartsWith('\\')) { Fail "$name must be a full path on this PC (like D:\Videos\Ujwalam)" 2 }
  $full = [IO.Path]::GetFullPath($dir).TrimEnd('\') + '\'
  $inst = [IO.Path]::GetFullPath($InstallRoot).TrimEnd('\') + '\'
  if ($full.StartsWith($inst, [StringComparison]::OrdinalIgnoreCase) -and -not $full.StartsWith((Join-Path $inst 'data\'), [StringComparison]::OrdinalIgnoreCase)) { Fail "$name may not be inside the install folder" 2 }
}
# Only the settings passed are written: -ClipMaker alone leaves settings.json alone (no file = the studio's first-run
# welcome still asks how to make clips).
$appSettingsGiven = $PSBoundParameters.ContainsKey('ClipsWhenRecording') -or $PSBoundParameters.ContainsKey('ClipsWhenLive') -or
  $PSBoundParameters.ContainsKey('RecordingsFolder') -or $PSBoundParameters.ContainsKey('ClipsFolder')
$settingsGiven = $appSettingsGiven -or $PSBoundParameters.ContainsKey('ClipMaker') -or $PSBoundParameters.ContainsKey('UpdateFolder')
if ($Uninstall -and ($Rollback -or $Repair -or $SettingsOnly -or $settingsGiven)) { Fail '-Uninstall cannot be combined with other actions or settings' 2 }
if ($DeleteData -and -not $Uninstall) { Fail '-DeleteData only goes with -Uninstall' 2 }
if ($Repair -and $Rollback) { Fail '-Repair and -Rollback cannot be combined' 2 }
if ($appSettingsGiven) {
  Test-Folder 'RecordingsFolder' $RecordingsFolder
  Test-Folder 'ClipsFolder' $ClipsFolder
  $sf = Join-Path $dataRoot 'core\settings.json'
  $s = Read-JsonFile $sf
  $clips = [ordered]@{ recording = 'ask'; live = 'ask' }
  if ($s.Contains('clips') -and $s['clips']) { foreach ($p in $s['clips'].PSObject.Properties) { $clips[$p.Name] = $p.Value } }
  $folders = [ordered]@{ recordings = $null; clips = $null }
  if ($s.Contains('folders') -and $s['folders']) { foreach ($p in $s['folders'].PSObject.Properties) { $folders[$p.Name] = $p.Value } }
  if ($PSBoundParameters.ContainsKey('ClipsWhenRecording')) { $clips['recording'] = $ClipsWhenRecording }
  if ($PSBoundParameters.ContainsKey('ClipsWhenLive')) { $clips['live'] = $ClipsWhenLive }
  if ($PSBoundParameters.ContainsKey('RecordingsFolder')) { $folders['recordings'] = $(if ($RecordingsFolder) { $RecordingsFolder } else { $null }) }
  if ($PSBoundParameters.ContainsKey('ClipsFolder')) { $folders['clips'] = $(if ($ClipsFolder) { $ClipsFolder } else { $null }) }
  $s['$comment'] = 'Ujwalam settings (Settings in the studio window). D284.'
  $s['clips'] = $clips
  $s['folders'] = $folders
  Write-JsonFile $sf $s
  Say "settings: clips when recording $($clips['recording']), when live $($clips['live']); recordings $(if ($folders['recordings']) { $folders['recordings'] } else { 'default' }); clips $(if ($folders['clips']) { $folders['clips'] } else { 'default' })"
}
if ($PSBoundParameters.ContainsKey('ClipMaker')) {
  if ($ClipMaker -and -not (Test-Path -LiteralPath (Join-Path $ClipMaker 'services\clip\clipper.py'))) { Fail "ClipMaker: no services\clip\clipper.py in $ClipMaker" 2 }
  $uf = Join-Path $dataRoot 'ujwalam.json'
  $u = Read-JsonFile $uf
  if ($ClipMaker) { $u['clipRoot'] = $ClipMaker } elseif ($u.Contains('clipRoot')) { $u.Remove('clipRoot') }
  Write-JsonFile $uf $u
  Say "clip maker: $(if ($ClipMaker) { $ClipMaker } else { 'not set' })"
}
if ($PSBoundParameters.ContainsKey('UpdateFolder')) {
  if ($UpdateFolder -and (-not [IO.Path]::IsPathRooted($UpdateFolder) -or -not (Test-Path -LiteralPath $UpdateFolder -PathType Container))) { Fail "UpdateFolder must be an existing folder given as a full path: $UpdateFolder" 2 }
}
# Written only once the install has succeeded (Codex review 2026-11-18): a failed or refused install changes no setting.
function Set-UpdateFolder {
  if (-not $script:updateFolderGiven) { return }
  $uf = Join-Path $dataRoot 'ujwalam.json'
  $u = Read-JsonFile $uf
  if ($UpdateFolder) { $u['updateFolder'] = [IO.Path]::GetFullPath($UpdateFolder).TrimEnd('\') } elseif ($u.Contains('updateFolder')) { $u.Remove('updateFolder') }
  Write-JsonFile $uf $u
  Say "update folder: $(if ($UpdateFolder) { $u['updateFolder'] } else { 'not set' })"
}
$script:updateFolderGiven = $PSBoundParameters.ContainsKey('UpdateFolder')
if ($SettingsOnly) {
  if (-not $settingsGiven) { Fail 'SettingsOnly needs at least one setting' 2 }
  Set-UpdateFolder
  exit 0
}

# The settings helper (tools\package\settings-backup.mjs) of the first of these folders that has it.
function Find-Helper([string[]]$dirs) {
  foreach ($d in $dirs) { if ($d) { $h = Join-Path $d 'tools\package\settings-backup.mjs'; if (Test-Path -LiteralPath $h -PathType Leaf) { return $h } } }
  return $null
}
function Find-Node([string[]]$dirs) {
  # A build's own Node.js (runtime\node\node.exe, bundled since 2026-11-19) first; else Node.js on PATH (older builds).
  foreach ($d in $dirs) { if ($d) { $b = Join-Path $d 'runtime\node\node.exe'; if (Test-Path -LiteralPath $b -PathType Leaf) { return $b } } }
  $n = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if ($n) { return $n.Source } else { return $null }
}
# Runs the helper; its lines are shown, a "backup-dir=" line is returned. $null and the exit code in $script:helperCode.
function Invoke-Helper([string]$nodeExe, [string]$helper, [string[]]$helperArgs) {
  # Windows PowerShell 5.1 turns a native program's stderr line into an error record; with 'Stop' that would end the
  # install, so this call alone runs with 'Continue' (the exit code decides). --no-warnings: no SQLite notice.
  $ErrorActionPreference = 'Continue'
  $out = & $nodeExe --no-warnings $helper @helperArgs 2>&1
  $script:helperCode = $LASTEXITCODE
  $dir = $null
  foreach ($l in @($out)) { $s = [string]$l; if ($s -match '^backup-dir=(.+)$') { $dir = $Matches[1] } elseif ($s.Trim()) { Say $s } }
  return $dir
}

# ---- uninstall (2026-11-18) ---------------------------------------------------------------------------------------
if ($Uninstall) {
  if (-not (Test-Path -LiteralPath $InstallRoot -PathType Container)) { Say "nothing to remove: $InstallRoot does not exist"; exit 0 }
  $verRe = '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-alpha\.[0-9]{1,6})?(\.replaced-[0-9]{8}-[0-9]{6})?$'
  # A version-named folder counts as Ujwalam's only when it holds a build's release.json and its Install-Ujwalam.ps1
  # or SHA256SUMS.txt: an -InstallRoot given by mistake (a shared folder) never loses an unrelated "1.2.3" folder.
  # (A damaged build missing all of these is named below and left for the user.)
  $isBuild = { param($d) (Test-Path -LiteralPath (Join-Path $d.FullName 'release.json') -PathType Leaf) -and ((Test-Path -LiteralPath (Join-Path $d.FullName 'Install-Ujwalam.ps1') -PathType Leaf) -or (Test-Path -LiteralPath (Join-Path $d.FullName 'SHA256SUMS.txt') -PathType Leaf)) }
  $named = @(Get-ChildItem -LiteralPath $InstallRoot -Directory -Force | Where-Object { $_.Name -cmatch $verRe })
  $notOurs = @($named | Where-Object { -not (& $isBuild $_) })
  $ours = @(@($named | Where-Object { & $isBuild $_ }) + @(Get-ChildItem -LiteralPath $InstallRoot -Directory -Force | Where-Object { $_.Name -match '^\.(staging|setup)-' }))
  if (-not (Test-Path -LiteralPath $currentFile) -and $ours.Count -eq 0) { Fail "no Ujwalam install found in $InstallRoot; nothing was removed" 2 }
  Lock-Install
  $running = @(Get-RunningUnder $InstallRoot)
  if ($running.Count) { Fail "Ujwalam is running from $InstallRoot ($($running.Count) program(s)): close the studio window first; nothing was removed" 11 }
  if (-not $NoShortcuts) {
    if (-not $StartMenuDir) { $StartMenuDir = [Environment]::GetFolderPath('Programs') }
    if (-not $DesktopDir) { $DesktopDir = [Environment]::GetFolderPath('Desktop') }
    foreach ($dir in @($StartMenuDir, $DesktopDir)) {
      foreach ($n in @($ShortcutName, $PracticeShortcutName, $OldLiveShortcutName, $SetupShortcutName)) {
        $l = Join-Path $dir $n
        if (Test-Path -LiteralPath $l -PathType Leaf) { Remove-Item -LiteralPath $l -Force; Say "removed shortcut: $l" }
      }
    }
  }
  foreach ($d in $ours) {
    # A link (junction) is removed as a link: Windows PowerShell's Remove-Item -Recurse would empty the folder it points at.
    if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { [IO.Directory]::Delete($d.FullName); Say "removed link $($d.Name)"; continue }
    Remove-Item -LiteralPath $d.FullName -Recurse -Force; Say "removed $($d.Name)"
  }
  foreach ($d in $notOurs) { Say "left $($d.Name) in $InstallRoot`: it has no release.json with Install-Ujwalam.ps1 or SHA256SUMS.txt, so it may not be Ujwalam's; delete it by hand if it is" }
  $keptFiles = @()
  foreach ($n in @('current.txt', 'previous.txt', 'Ujwalam.cmd', 'ujwalam-start.exe', 'ujwalam.ico', 'Ujwalam-Setup.exe')) {
    $f = Join-Path $InstallRoot $n
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { continue }
    try { Remove-Item -LiteralPath $f -Force -ErrorAction Stop } catch { $keptFiles += $n }
  }
  if ($keptFiles.Count) { Say "could not remove $($keptFiles -join ', ') (in use); delete them by hand later" }
  if ($DeleteData) {
    if (Test-Path -LiteralPath $dataRoot) { Remove-Item -LiteralPath $dataRoot -Recurse -Force; Say "deleted your data folder $dataRoot" }
  } elseif (Test-Path -LiteralPath $dataRoot) {
    Say "kept your data folder $dataRoot (settings, projects, recordings, clips, logs); installing Ujwalam again uses it"
  }
  Unlock-Install
  $left = @(Get-ChildItem -LiteralPath $InstallRoot -Force)
  if ($left.Count -eq 0) { Remove-Item -LiteralPath $InstallRoot -Force; Say "removed $InstallRoot" }
  else { Say "left in $InstallRoot`: $(($left | ForEach-Object { $_.Name }) -join ', ')" }
  Say 'stream keys and sign-ins stay in Windows Credential Manager (entries named Ujwalam/...): remove them there by hand if you want.'
  Say 'Ujwalam is removed.'
  exit 0
}

if ($Rollback) {
  $cur = Read-Pointer $currentFile
  $prev = Read-Pointer $previousFile
  if (-not $prev) { Fail "no previous version recorded in $previousFile" 5 }
  if (-not (Test-Path -LiteralPath (Join-Path (Join-Path $InstallRoot $prev) 'Ujwalam.cmd'))) { Fail "previous version folder $prev is missing" 5 }
  # A rollback puts settings back too: never while Ujwalam runs (it would write them again). The lock comes first, so
  # Ujwalam cannot start between this check and the end of the restore.
  Lock-Install
  if (@(Get-RunningUnder $InstallRoot).Count) { Fail 'Ujwalam is running: close the studio window first, then roll back; nothing was changed' 12 }
  $hasData = (Test-Path -LiteralPath $dataRoot -PathType Container) -and @(Get-ChildItem -LiteralPath $dataRoot -Force | Select-Object -First 1).Count -gt 0
  if ($cur -and $hasData) {
    # The settings go back with the version, all or nothing; without the backup of that update the version stays
    # (-Force: switch anyway and keep the current settings as they are).
    # The newer version's helper first (1.0 plan Phase 7): an alpha's helper does not know release names like "1.0.0",
    # so rolling forward from an alpha to 1.0.0 must use 1.0.0's.
    $vers = @($cur, $prev)
    $kc = Get-VerKey $cur; $kp = Get-VerKey $prev
    if ($kp -and (-not $kc -or $kp -gt $kc)) { $vers = @($prev, $cur) }
    $dirs = @(($vers | ForEach-Object { Join-Path $InstallRoot $_ }) + $PSScriptRoot)
    $nodeExe = Find-Node $dirs
    $helper = Find-Helper $dirs
    if (-not $nodeExe -or -not $helper) {
      if (-not $Force) { Fail 'settings cannot be put back (Node.js or the settings helper was not found); the version was not changed (-Rollback -Force switches anyway and keeps the current settings)' 13 }
      Say 'settings: not put back (-Force); your current settings stay as they are'
    } else {
      [void](Invoke-Helper $nodeExe $helper @('restore', '--data', $dataRoot, '--from', $cur, '--to', $prev))
      if ($script:helperCode -eq 3 -and $Force) { Say 'settings: no backup for this rollback (-Force); your current settings stay as they are' }
      elseif ($script:helperCode -eq 3) { Fail "there is no settings backup from the update $prev -> $cur, so the settings of $prev cannot be put back; the version was not changed (-Rollback -Force switches anyway and keeps the current settings)" 13 }
      elseif ($script:helperCode -ne 0) { Fail 'settings could not be put back (see above); nothing was changed: the version and every setting stay as they were' 13 }
    }
  }
  Write-Pointer $currentFile $prev
  if ($cur) { Write-Pointer $previousFile $cur }
  Say "rolled back: current $prev (was $cur); run Install-Ujwalam.ps1 -Rollback again to switch back"
  exit 0
}

# ---- package -------------------------------------------------------------------------------------------------------
$pkg = $PSScriptRoot
$releaseFile = Join-Path $pkg 'release.json'
if (-not (Test-Path -LiteralPath $releaseFile)) { Fail 'release.json not found next to this script: run it from the unzipped build folder' 2 }
$release = Get-Content -LiteralPath $releaseFile -Raw | ConvertFrom-Json
$version = [string]$release.version
if ($version -cnotmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-alpha\.[0-9]{1,6})?$') { Fail "release.json version '$version' is not X.Y.Z or X.Y.Z-alpha.N" 2 }
Say "Ujwalam $version -> $InstallRoot\$version"

# ---- prerequisites (read only; nothing is installed) --------------------------------------------------------------
$problems = @()
# Builds since 2026-11-19 carry their runtimes (release.json "runtime"): Node.js in runtime\node, the Visual C++ runtime
# DLLs next to every exe, Python and ffmpeg in runtime\. Nothing on the PC is needed or checked for those.
$bundled = $release.PSObject.Properties.Name -contains 'runtime' -and $release.runtime
$bundledNode = Join-Path $pkg 'runtime\node\node.exe'
$nodeExe = $null
if ($bundled -and (Test-Path -LiteralPath $bundledNode -PathType Leaf)) {
  $nodeExe = $bundledNode
  Say "Node.js $($release.runtime.node.version): bundled"
} else {
  $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $node) {
    $problems += "Node.js $($release.nodeMin) or newer is not on PATH (install it from nodejs.org, then run this again)"
  } else {
    $nodeExe = $node.Source
    $nv = (& $nodeExe --version 2>$null)
    $have = [version]((([string]$nv).Trim().TrimStart('v') -split '-')[0])
    $need = [version]([string]$release.nodeMin)
    if ($have -lt $need) { $problems += "Node.js $have is too old: $need or newer is needed" } else { Say "Node.js $have (needs $need): ok" }
  }
}
$vc = $null
if ($bundled -and $release.runtime.PSObject.Properties.Name -contains 'vcRuntime') {
  $vc = 'bundled'
  Say "Visual C++ x64 runtime $($release.runtime.vcRuntime.version): bundled next to the programs"
} else {
  foreach ($k in @('HKLM:\SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\X64', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\VisualStudio\14.0\VC\Runtimes\X64')) {
    try { $p = Get-ItemProperty -LiteralPath $k -ErrorAction Stop; if ($p.Installed -eq 1) { $vc = $p; break } } catch { }
  }
}
if (-not $vc) {
  $problems += 'Microsoft Visual C++ 2015-2022 Redistributable (x64) is not installed (download vc_redist.x64.exe from Microsoft, then run this again)'
} elseif ($vc -ne 'bundled') {
  $vcv = [version]("{0}.{1}.{2}" -f $vc.Major, $vc.Minor, $vc.Bld)
  $min = $null
  if ($release.PSObject.Properties.Name -contains 'vcRuntimeMin' -and $release.vcRuntimeMin) { $min = [version]([string]$release.vcRuntimeMin) }
  if ($min -and $vcv -lt $min) { $problems += "Visual C++ runtime $vcv is older than $min (the host was built with that toolset): update vc_redist.x64.exe" }
  else { Say "Visual C++ x64 runtime $vcv$(if ($min) { " (needs $min)" }): ok" }
}
if ($problems.Count) { foreach ($p in $problems) { Write-Host "[install] MISSING: $p" }; Fail 'prerequisites missing; nothing was installed' 6 }

# ---- checksums ----------------------------------------------------------------------------------------------------
function Test-Sums([string]$root) {
  $sumsFile = Join-Path $root 'SHA256SUMS.txt'
  if (-not (Test-Path -LiteralPath $sumsFile)) { return @('SHA256SUMS.txt is missing') }
  $bad = @()
  $listed = @{}
  foreach ($line in Get-Content -LiteralPath $sumsFile) {
    if (-not $line.Trim()) { continue }
    if ($line -notmatch '^([0-9a-f]{64})  (.+)$') { $bad += "bad line in SHA256SUMS.txt"; continue }
    $hash = $Matches[1]; $rel = $Matches[2]
    if ($rel -match '(^|/)\.\.(/|$)' -or $rel.StartsWith('/') -or $rel -match '^[A-Za-z]:') { $bad += "unsafe path $rel"; continue }
    $listed[$rel.ToLowerInvariant()] = $true
    $f = Join-Path $root ($rel -replace '/', '\')
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { $bad += "missing $rel"; continue }
    # .NET SHA256, not Get-FileHash: the Utility module fails to load in Windows PowerShell 5.1 started from pwsh 7 (inherited PSModulePath).
    $fs = [System.IO.File]::OpenRead($f)
    try { $h = ([System.BitConverter]::ToString([System.Security.Cryptography.SHA256]::Create().ComputeHash($fs)) -replace '-', '').ToLowerInvariant() } finally { $fs.Dispose() }
    if ($h -ne $hash) { $bad += "changed $rel" }
  }
  $rootFull = [System.IO.Path]::GetFullPath($root).TrimEnd('\') + '\'
  foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File -Force) {
    $rel = $f.FullName.Substring($rootFull.Length) -replace '\\', '/'
    if ($rel -eq 'SHA256SUMS.txt') { continue }
    if (-not $listed.ContainsKey($rel.ToLowerInvariant())) { $bad += "extra file $rel" }
  }
  return $bad
}

Say 'verifying SHA256SUMS.txt ...'
$bad = @(Test-Sums $pkg)
if ($bad.Count) { $bad | Select-Object -First 20 | ForEach-Object { Write-Host "[install]   $_" }; Fail "$($bad.Count) checksum problem(s) in the unzipped build; unzip it again" 7 }
Say 'checksums ok'

# ---- copy ---------------------------------------------------------------------------------------------------------
# The lock first: no second install and no Ujwalam start from here on (a studio that already runs is found below).
Lock-Install
$target = Join-Path $InstallRoot $version
$pkgFull = [System.IO.Path]::GetFullPath($pkg).TrimEnd('\')
if ($pkgFull -ieq $target.TrimEnd('\')) { Fail 'run this from the unzipped build, not from the installed folder' 2 }
# LU6 (D349): is Ujwalam running from this install? Then nothing it uses is replaced (live install).
$running = @(Get-RunningUnder $InstallRoot | Where-Object { -not ($_.Cmd -and $_.Cmd.IndexOf((Norm-Path ($pkgFull + '\')), [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.Cmd -match 'Install-Ujwalam\.ps1') })
$live = $running.Count -gt 0
if ($live) { Say "Ujwalam is running from $InstallRoot ($($running.Count) program(s)): live install. Nothing the running copy uses is replaced; $version goes next to it." }
if ($AdoptPackage) {
  # Only a build Ujwalam-Setup.exe unpacked into <InstallRoot>\.setup-*\ (same disk: one rename, no second copy).
  $adoptParent = Split-Path -Parent $pkgFull
  if (-not ((Split-Path -Leaf $adoptParent) -like '.setup-*') -or -not ((Split-Path -Parent $adoptParent).TrimEnd('\') -ieq $InstallRoot.TrimEnd('\'))) { Fail '-AdoptPackage is only for a build that Ujwalam-Setup.exe unpacked into the install folder' 2 }
}
# Repair (2026-11-18): an intact copy of the same version is kept; only the launcher files and shortcuts are put back.
# Files that the running program adds (a log in bin\) are not damage: only missing or changed files count.
$intact = $false
if ($Repair -and (Test-Path -LiteralPath $target)) {
  $damage = @(Test-Sums $target | Where-Object { $_ -notlike 'extra file *' })
  if ($damage.Count -eq 0) { $intact = $true; Say "repair: $version is intact (every file matches SHA256SUMS.txt); the launcher files and shortcuts are put back" }
  else { Say "repair: $($damage.Count) problem(s) in $version ($($damage[0])): reinstalling it"; $Force = $true }
} elseif ((Test-Path -LiteralPath $target) -and -not $Force -and (Read-Pointer $currentFile) -ne $version -and -not ($live -and @(Get-RunningUnder $target).Count -gt 0)) {
  # A folder for this version that current.txt does not name: an earlier attempt that stopped before the switch (a
  # failed settings backup, a launcher file in use), or the newer version a rollback left (Codex review 2026-11-18).
  # The same build (its SHA256SUMS.txt is this package's) and intact: used as it is, the install goes on from there.
  # Otherwise (damaged, or another build with the same version) it is kept aside, renamed, and installed again.
  $sameBuild = (Test-Path -LiteralPath (Join-Path $target 'SHA256SUMS.txt') -PathType Leaf) -and ((Get-Sha256 (Join-Path $target 'SHA256SUMS.txt')) -eq (Get-Sha256 (Join-Path $pkg 'SHA256SUMS.txt')))
  $damage = @(if ($sameBuild) { Test-Sums $target | Where-Object { $_ -notlike 'extra file *' } } else { 'another build of the same version' })
  if ($damage.Count -eq 0) { $intact = $true; Say "$version is already unpacked in $target and intact (from an earlier attempt or a rollback): using it" }
  else { Say "the $version folder from an earlier attempt is not this build or has problems ($($damage[0])): installing it again"; $Force = $true }
}
if ((Test-Path -LiteralPath $target) -and -not $intact) {
  if ($live -and @(Get-RunningUnder $target).Count -gt 0) { Fail "$version is the version that is running now; nothing was changed (close Ujwalam first to reinstall it)" 4 }
  if (-not $Force) { Fail "$version is already installed in $target (use -Force to reinstall it; the old folder is kept, renamed)" 4 }
  $kept = "$target.replaced-$((Get-Date).ToString('yyyyMMdd-HHmmss'))"
  Move-Item -LiteralPath $target -Destination $kept
  Say "old $version folder kept as $kept"
}
if ($intact) {
  # nothing to copy
} elseif ($AdoptPackage) {
  Move-Item -LiteralPath $pkgFull -Destination $target
  $pkg = $target # the launcher files below come from the moved folder
} else {
  $staging = Join-Path $InstallRoot ".staging-$version-$PID"
  Copy-Item -LiteralPath $pkg -Destination $staging -Recurse
  $bad = @(Test-Sums $staging)
  if ($bad.Count) { Fail "the copy in $staging failed verification ($($bad[0])); it was left there for inspection" 7 }
  Move-Item -LiteralPath $staging -Destination $target
}

# Top-level launcher files, BEFORE current.txt changes (Codex review of D349): a failure stops the install with
# current.txt still naming the version that worked. Live install: a file the running copy uses (ujwalam-start.exe it
# runs from, Ujwalam.cmd a console runs; cmd.exe reads a running batch file again after each call) is never replaced.
# It is kept only when that is certain: a running program is or names it, or Windows refuses it with a sharing
# violation. Any other failure (disk full, access denied, a missing file) stops with an error. A replacement goes
# through a temp file in the same folder and one rename, so a half-written launcher never takes the old one's place.
$keptTop = @()
function Copy-Top([string]$name, [bool]$required, [bool]$soft = $false) {
  $src = Join-Path $pkg $name
  $dst = Join-Path $InstallRoot $name
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
    if ($required) { Fail "$name is missing from the unzipped build; current.txt was not changed" 10 }
    return
  }
  $tmp = "$dst.$PID.new"
  try {
    # Inside the try: reading a file another program holds open is a sharing violation too.
    if ((Test-Path -LiteralPath $dst -PathType Leaf) -and ((Get-Sha256 $src) -eq (Get-Sha256 $dst))) { return }
    if ($live -and (Test-Path -LiteralPath $dst) -and (Test-InUse $running $dst)) { $script:keptTop += $name; return }
    [System.IO.File]::Copy($src, $tmp, $true)
    # [NullString]::Value, not $null: PowerShell passes $null to a .NET string parameter as "", and File.Replace
    # refuses an empty backup path ("The path is not of a legal form"; alpha.35 install, the first changed launcher)
    if (Test-Path -LiteralPath $dst -PathType Leaf) { [System.IO.File]::Replace($tmp, $dst, [NullString]::Value) } else { [System.IO.File]::Move($tmp, $dst) }
  } catch {
    # ERROR_UNABLE_TO_MOVE_REPLACEMENT (1176): Windows already removed $dst; the new copy in $tmp is the only one left,
    # so it is moved into place instead of being deleted (else the root file, e.g. the Start-menu Setup, is gone).
    $e0 = $_.Exception; while ($e0.InnerException -and -not ($e0 -is [System.IO.IOException])) { $e0 = $e0.InnerException }
    if ((($e0.HResult -band 0xFFFF) -eq 1176) -and -not (Test-Path -LiteralPath $dst) -and (Test-Path -LiteralPath $tmp)) {
      try { [System.IO.File]::Move($tmp, $dst); return } catch { }
    }
    try { if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force } } catch { }
    $e = $_.Exception
    while ($e.InnerException -and -not ($e -is [System.IO.IOException])) { $e = $e.InnerException }
    $code = $e.HResult -band 0xFFFF
    # ERROR_SHARING_VIOLATION (32) or ERROR_LOCK_VIOLATION (33): another program has it open; certain to be in use.
    if ($live -and ($e -is [System.IO.IOException]) -and ($code -eq 32 -or $code -eq 33)) { $script:keptTop += $name; return }
    # Ujwalam-Setup.exe may be the program running this install (started from the install folder): keep the old one.
    if ($soft) { Say "kept the current $name ($($e.Message.Trim())); the next install replaces it"; return }
    Fail "could not replace $dst ($($e.Message.Trim())); current.txt was not changed, the new version folder $version stays for a retry" 10
  }
}
# The shortcuts' target first: a windowless exe that runs the version in current.txt (no console window, D191;
# 2026-11-08).
Copy-Top 'ujwalam-start.exe' $true
# Setup (2026-11-18): update, repair, roll back and uninstall from the Start menu without the build folder. Before the
# stop below: an alpha's Setup reads only "X.Y.Z-alpha.N" and would not see the release package of a second run.
Copy-Top 'Ujwalam-Setup.exe' $false $true
$cur = Read-Pointer $currentFile
# 1.0 plan Phase 7: the ujwalam-start.exe of an alpha reads only "X.Y.Z-alpha.N" from current.txt. If the running alpha
# keeps it in use, switching current.txt to a release ("1.0.0") would leave every shortcut unable to start Ujwalam, so
# the switch waits, before the launcher, the icon or any setting is changed: the new version folder stays, and running
# this version's Setup again after Ujwalam has closed finishes the install. The message names that Setup.
if (($keptTop -contains 'ujwalam-start.exe') -and (Test-Release $version) -and -not (Test-Release $cur)) {
  $stays = if ($cur) { " Ujwalam $cur stays as it is and starts as before." } else { '' }
  $again = $null
  if ($UpdateFolder) { $f = Join-Path $UpdateFolder "Ujwalam-Setup-$version.exe"; if (Test-Path -LiteralPath $f -PathType Leaf) { $again = $f } }
  $rootSetup = Join-Path $InstallRoot 'Ujwalam-Setup.exe'
  $pkgSetup = Join-Path $pkg 'Ujwalam-Setup.exe'
  if (-not $again -and (Test-Path -LiteralPath $rootSetup -PathType Leaf) -and (Test-Path -LiteralPath $pkgSetup -PathType Leaf) -and ((Get-Sha256 $rootSetup) -eq (Get-Sha256 $pkgSetup))) {
    $again = "$rootSetup (Start menu: $([IO.Path]::GetFileNameWithoutExtension($SetupShortcutName)))"
  }
  $run = if ($again) { "run $again" } else { "run the Setup of $version" }
  Fail "Ujwalam is open, so its start program could not be updated for $version. Close Ujwalam, then $run to finish the update. Your settings, shortcuts and the version Ujwalam starts were not changed; the new $version folder is kept for that second run.$stays" 15
}
Copy-Top 'Ujwalam.cmd' $true
# The shortcuts' icon (app/studio/res/ujwalam.ico), kept in the install root so it survives version switches.
Copy-Top 'ujwalam.ico' $false

# ---- settings backup (2026-11-18), BEFORE current.txt changes ------------------------------------------------------
# An install that changes an existing install (an update, a repair, a reinstall over kept data) never goes ahead
# without a backup of the settings and project files; a failed backup stops here with current.txt unchanged.
$backupDir = $null
$hasData = (Test-Path -LiteralPath $dataRoot -PathType Container) -and @(Get-ChildItem -LiteralPath $dataRoot -Force | Select-Object -First 1).Count -gt 0
# The bundled Node.js as installed (with -AdoptPackage the package folder has been moved into $target by now).
if ($bundled) { $tn = Join-Path $target 'runtime\node\node.exe'; if (Test-Path -LiteralPath $tn -PathType Leaf) { $nodeExe = $tn } }
if ($hasData) {
  $helper = Find-Helper @($target)
  if (-not $helper) { Fail "tools\package\settings-backup.mjs is missing from $version; current.txt was not changed" 10 }
  $reason = if (-not $cur) { 'install' } elseif ($cur -eq $version) { 'repair' } else { 'update' }
  $helperArgs = @('backup', '--data', $dataRoot, '--from', $(if ($cur) { $cur } else { 'none' }), '--to', $version, '--reason', $reason)
  # The backup a rollback of the current version needs is never pruned, however many repairs come after it.
  $prevNow = Read-Pointer $previousFile
  if ($cur -and $prevNow -and $prevNow -ne $cur) { $helperArgs += @('--pin-from', $prevNow, '--pin-to', $cur) }
  $backupDir = Invoke-Helper $nodeExe $helper $helperArgs
  if ($script:helperCode -ne 0 -or -not $backupDir) { Fail "the settings backup failed (see above); current.txt was not changed, nothing in your data folder was touched" 13 }
}

# The switch. While Ujwalam runs (live install) this is safe on air: current.txt is read only when Ujwalam starts
# (ujwalam-start.exe, Ujwalam.cmd), so the running studio, its stream and its recording are not touched; nothing it
# uses was replaced above, and the lock keeps a new start from reading the pointers half-written.
if ($cur -and $cur -ne $version) { Write-Pointer $previousFile $cur }
Write-Pointer $currentFile $version
try { Set-UpdateFolder } catch { Say "WARNING: the update folder could not be saved in ujwalam.json ($($_.Exception.Message.Trim())); the install itself is done" }
New-Item -ItemType Directory -Force -Path $dataRoot | Out-Null
Say "installed: current $version$(if ($cur -and $cur -ne $version) { ", previous $cur (Install-Ujwalam.ps1 -Rollback switches back)" })"
foreach ($k in $keptTop) { Say "kept $k in $InstallRoot`: the running Ujwalam uses it (it still starts the version in current.txt); run this installer again after Ujwalam has closed to replace it" }
if ($backupDir) {
  [void](Invoke-Helper $nodeExe $helper @('verify', '--data', $dataRoot, '--backup', $backupDir))
  if ($script:helperCode -ne 0) { Say "WARNING: see the line above; the backup in $backupDir has every file as it was before the install" }
}

# ---- hand-over to the running Ujwalam (LU6, D349) -----------------------------------------------------------------
if ($live -and $NoHandOver) {
  Say 'Ujwalam is running: the new version runs from the next start (close the studio window and open Ujwalam again).'
} elseif ($live) {
  Say "handing $version to the running Ujwalam's update queue ..."
  $reply = Send-LiveInstall $target 600000
  if ($null -eq $reply) {
    Say 'the running Ujwalam does not take live updates (feature flag service-swap is off, or it is an older version): the new version runs from the next start.'
  } elseif (-not $reply.ok) {
    Say "the running Ujwalam did not take it ($($reply.reason)): the new version runs from the next start."
  } else {
    foreach ($x in @($reply.results)) { if ($x) { Say "  $($x.text)" } }
    foreach ($x in @($reply.skipped)) { if ($x) { Say "  $($x.text)" } }
    Say 'the next start runs the new version in full.'
  }
}

# System.AppUserModel.ID on a .lnk: WScript.Shell cannot write it, so IShellLinkW + IPropertyStore through a small C#
# type (Add-Type, compiled once per run; no window).
function Initialize-ShortcutAppId {
  if ('UjwalamShortcutAppId' -as [type]) { return }
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;
public static class UjwalamShortcutAppId {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class CShellLink {}
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  interface IPropertyStore {
    [PreserveSig] int GetCount(out uint c);
    [PreserveSig] int GetAt(uint i, out PropertyKey k);
    [PreserveSig] int GetValue(ref PropertyKey k, out PropVariant v);
    [PreserveSig] int SetValue(ref PropertyKey k, ref PropVariant v);
    [PreserveSig] int Commit();
  }
  [StructLayout(LayoutKind.Sequential, Pack = 4)] struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Explicit, Size = 24)] struct PropVariant { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr p; }
  [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant v);
  static PropertyKey Key() { PropertyKey k; k.fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"); k.pid = 5; return k; }
  static object Open(string path, int mode) { object l = new CShellLink(); ((IPersistFile)l).Load(path, mode); return l; }
  public static void Set(string path, string id) {
    object l = Open(path, 2); // STGM_READWRITE
    try {
      IPropertyStore s = (IPropertyStore)l;
      PropertyKey k = Key();
      PropVariant v = new PropVariant(); v.vt = 31; v.p = Marshal.StringToCoTaskMemUni(id); // VT_LPWSTR
      try { Marshal.ThrowExceptionForHR(s.SetValue(ref k, ref v)); } finally { PropVariantClear(ref v); }
      Marshal.ThrowExceptionForHR(s.Commit());
      ((IPersistFile)l).Save(path, true);
    } finally { Marshal.ReleaseComObject(l); }
  }
  public static string Get(string path) {
    object l = Open(path, 0); // STGM_READ
    try {
      IPropertyStore s = (IPropertyStore)l;
      PropertyKey k = Key();
      PropVariant v;
      if (s.GetValue(ref k, out v) != 0) return null;
      try { return v.vt == 31 ? Marshal.PtrToStringUni(v.p) : null; } finally { PropVariantClear(ref v); }
    } finally { Marshal.ReleaseComObject(l); }
  }
}
"@
}
function Set-ShortcutAppId([string]$path, [string]$id) { Initialize-ShortcutAppId; [UjwalamShortcutAppId]::Set($path, $id) }
function Get-ShortcutAppId([string]$path) { Initialize-ShortcutAppId; return [UjwalamShortcutAppId]::Get($path) }
# ---- shortcuts ----------------------------------------------------------------------------------------------------
# After the switch nothing is undone (Codex review 2026-11-18): the new version is installed and works; a shortcut that
# cannot be written is reported, and Repair in Ujwalam setup puts it back.
if (-not $NoShortcuts) { try {
  if (-not $StartMenuDir) { $StartMenuDir = [Environment]::GetFolderPath('Programs') }
  if (-not $DesktopDir) { $DesktopDir = [Environment]::GetFolderPath('Desktop') }
  $shell = New-Object -ComObject WScript.Shell
  $iconFile = Join-Path $InstallRoot 'ujwalam.ico'
  $iconLoc = if (Test-Path -LiteralPath $iconFile) { "$iconFile,0" } else { (Join-Path $InstallRoot 'ujwalam-start.exe') + ',0' }
  # The description follows the version: "Ujwalam" for a release (1.0.0 on), "Ujwalam alpha" for an alpha build.
  $appName = if (Test-Release $version) { 'Ujwalam' } else { 'Ujwalam alpha' }
  foreach ($dir in @($StartMenuDir, $DesktopDir)) {
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $lnk = $shell.CreateShortcut((Join-Path $dir $ShortcutName))
    $lnk.TargetPath = Join-Path $InstallRoot 'ujwalam-start.exe'
    $lnk.Arguments = '--live --allow-devices' # capture card, facecam, mic (D282); stream targets set up (D354)
    $lnk.WorkingDirectory = $InstallRoot
    $lnk.IconLocation = $iconLoc
    $lnk.Description = "$appName, stream targets set up (going live still needs a Start stream click)"
    $lnk.Save()
    Set-ShortcutAppId (Join-Path $dir $ShortcutName) $AppUserModelId
    Say "shortcut: $(Join-Path $dir $ShortcutName)"
    $lnk = $shell.CreateShortcut((Join-Path $dir $PracticeShortcutName))
    $lnk.TargetPath = Join-Path $InstallRoot 'ujwalam-start.exe'
    $lnk.Arguments = '--allow-devices'
    $lnk.WorkingDirectory = $InstallRoot
    $lnk.IconLocation = $iconLoc
    $lnk.Description = "$appName, practice: devices, no streaming (runs the version in current.txt)"
    $lnk.Save()
    Set-ShortcutAppId (Join-Path $dir $PracticeShortcutName) $AppUserModelId
    Say "shortcut: $(Join-Path $dir $PracticeShortcutName)"
    $old = Join-Path $dir $OldLiveShortcutName
    if (Test-Path -LiteralPath $old) { Remove-Item -LiteralPath $old -Force; Say "removed old shortcut: $old" }
  }
  $setupExe = Join-Path $InstallRoot 'Ujwalam-Setup.exe'
  if (Test-Path -LiteralPath $setupExe -PathType Leaf) {
    $lnk = $shell.CreateShortcut((Join-Path $StartMenuDir $SetupShortcutName))
    $lnk.TargetPath = $setupExe
    $lnk.Arguments = ''
    $lnk.WorkingDirectory = $InstallRoot
    $lnk.IconLocation = $iconLoc
    $lnk.Description = 'Update, repair, roll back or remove Ujwalam (your data is kept)'
    $lnk.Save()
    Say "shortcut: $(Join-Path $StartMenuDir $SetupShortcutName)"
  }
  # The app's own pin (Windows keeps a copy of a pinned shortcut here): an earlier install pinned it without the id, so
  # the running studio got a separate button. Only a .lnk that points at this install's ujwalam-start.exe is touched,
  # and only its taskbar id is changed. Explorer may show the change only after the next sign-in (or unpin and pin again).
  if (-not $TaskbarPinDir -and $env:APPDATA) { $TaskbarPinDir = Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar' }
  $startExe = [System.IO.Path]::GetFullPath((Join-Path $InstallRoot 'ujwalam-start.exe'))
  if ($TaskbarPinDir -and (Test-Path -LiteralPath $TaskbarPinDir -PathType Container)) {
    foreach ($p in @(Get-ChildItem -LiteralPath $TaskbarPinDir -Filter '*.lnk' -File)) {
      $target = $shell.CreateShortcut($p.FullName).TargetPath
      if (-not $target -or [System.IO.Path]::GetFullPath($target) -ne $startExe) { continue }
      if ((Get-ShortcutAppId $p.FullName) -eq $AppUserModelId) { continue }
      Set-ShortcutAppId $p.FullName $AppUserModelId
      Say "pinned taskbar shortcut: taskbar id set on $($p.Name)"
    }
  }
} catch {
  Say "WARNING: the shortcuts could not be written ($($_.Exception.Message.Trim())). Ujwalam $version is installed and works; run Ujwalam setup and choose Repair (or this installer again) to put them back."
} }

# ---- older versions (reported, never deleted) ---------------------------------------------------------------------
$keep = @($version, (Read-Pointer $previousFile)) | Where-Object { $_ }
$older = Get-ChildItem -LiteralPath $InstallRoot -Directory | Where-Object { $_.Name -cmatch '^[0-9]{1,6}\.[0-9]{1,6}\.[0-9]{1,6}(-alpha\.[0-9]{1,6})?(\.replaced-[0-9]{8}-[0-9]{6})?$' -and $keep -notcontains $_.Name }
# Live install: the folder the running copy uses is never offered for removal.
if ($live) { $older = $older | Where-Object { -not (Test-InUse $running ($_.FullName.TrimEnd('\') + '\')) } }
if ($older) { Say "older folders you may remove by hand: $(($older | ForEach-Object { $_.Name }) -join ', ')" }
Say 'done. Start Ujwalam from the shortcut (no console window; close the studio window to stop), or run Ujwalam.cmd in the install folder from a terminal.'
exit 0

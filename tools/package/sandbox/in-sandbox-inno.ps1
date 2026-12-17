# SPDX-License-Identifier: GPL-3.0-or-later
<#
.SYNOPSIS
  Runs INSIDE Windows Sandbox (started by tools/package/sandbox/inno-check.mjs): the Inno Setup installer's scenarios
  a, e, d1, r, m, b, f, g, c, d2, i, j, k, l on a fresh Windows (see inno-check.mjs; one folder, updated in place: D481;
  data brought over by group, repair, start with Windows, uninstall by group: D483). Results: <Out>\results.json (one entry per scenario: ok,
  seconds, detail), setup logs, screenshots and file lists next to it, then <Out>\done.json. Shuts the Sandbox down
  unless -KeepOpen.
#>
param(
  [Parameter(Mandatory = $true)][string]$New,
  [Parameter(Mandatory = $true)][string]$Plus1,
  [Parameter(Mandatory = $true)][string]$Prev,
  [Parameter(Mandatory = $true)][string]$Old,
  [Parameter(Mandatory = $true)][string]$Out,
  [string]$Version = '1.0.5',
  [string]$Plus1Version = '1.0.5+1',
  [int]$StartTimeoutS = 300,
  [switch]$KeepOpen
)
Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
$transcript = Join-Path $Out 'in-sandbox.log'
function Note([string]$m) { Add-Content -LiteralPath $transcript -Value ("{0:HH:mm:ss} {1}" -f (Get-Date), $m) }
Note "started as $env:USERNAME"

$AppKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{5846DED5-EBCD-485F-80F5-D54947A72EB1}_is1'
$RootA = 'C:\Test Folder\Ujwalam'
$RootB = 'C:\Ujwalam B'
$RootM = 'C:\Ujwalam M'
# D483: a folder with Ujwalam data the data is brought from (move: i, copy: j) and the fresh copies made from them.
$RootS = 'C:\Ujwalam Src'
$RootS2 = 'C:\Ujwalam Src2'
$RootI = 'C:\Ujwalam I'
$RootJ = 'C:\Ujwalam J'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
# The name the studio sees for the +1 test setup in scenario g: a version above $Version.
$vp = $Version.Split('.')
$Higher = '{0}.{1}.{2}' -f $vp[0], $vp[1], ([int]$vp[2] + 1)
$UpdName = "Ujwalam-Setup-$Higher.exe"
$OldRoot = Join-Path $env:LOCALAPPDATA 'Ujwalam'
$StartMenu = [Environment]::GetFolderPath('Programs')
$Desktop = [Environment]::GetFolderPath('Desktop')
$Lnks = @((Join-Path $StartMenu 'Ujwalam.lnk'), (Join-Path $StartMenu 'Ujwalam (practice).lnk'), (Join-Path $Desktop 'Ujwalam.lnk'))
$steps = New-Object System.Collections.ArrayList
$script:uiWaits = 0

function Step([string]$name, [scriptblock]$body) {
  Note "== $name"
  $t = [Diagnostics.Stopwatch]::StartNew()
  $r = [ordered]@{ name = $name; ok = $false; seconds = 0; detail = @{} }
  try { $r.detail = & $body; $r.ok = [bool]$r.detail.ok } catch { $r.detail = @{ error = "$($_.Exception.Message) at $($_.InvocationInfo.ScriptLineNumber)" } }
  $r.seconds = [math]::Round($t.Elapsed.TotalSeconds, 1)
  Note ("   ok={0} {1}s" -f $r.ok, $r.seconds)
  [void]$steps.Add($r)
  return $r.ok
}
function Fails($checks) { @($checks.Keys | Where-Object { -not $checks[$_] }) }
function Key { if (Test-Path $AppKey) { Get-ItemProperty $AppKey } else { $null } }
function Read-Text([string]$f) { if (Test-Path -LiteralPath $f) { (Get-Content -LiteralPath $f -Raw).Trim() } else { $null } }
function Lnk-Target([string]$lnk) { if (-not (Test-Path -LiteralPath $lnk)) { return $null }; (New-Object -ComObject WScript.Shell).CreateShortcut($lnk).TargetPath }
# One folder (D481): the marker and program\ are there; no version folder (a folder holding release.json directly in
# the root, other than program), no current.txt or previous.txt, no old program copy left by Setup.
function One-Folder([string]$root) {
  $vers = @(Get-ChildItem -LiteralPath $root -Directory -Force -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'program' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'release.json')) })
  [ordered]@{
    marker = Test-Path -LiteralPath "$root\ujwalam-install.json"
    program = Test-Path -LiteralPath "$root\program\release.json"
    noVersionFolders = ($vers.Count -eq 0)
    noCurrentTxt = -not (Test-Path -LiteralPath "$root\current.txt")
    noPreviousTxt = -not (Test-Path -LiteralPath "$root\previous.txt")
    noOldProgramCopy = -not (Test-Path -LiteralPath "$root\.setup-old-program")
  }
}
function Add-Checks($c, $more) { foreach ($k in @($more.Keys)) { $c[$k] = $more[$k] }; $c }

function Save-Screenshot([string]$name) {
  Add-Type -AssemblyName System.Windows.Forms, System.Drawing
  $b = [Windows.Forms.SystemInformation]::VirtualScreen
  $bmp = New-Object Drawing.Bitmap $b.Width, $b.Height
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
  $bmp.Save((Join-Path $Out $name), [Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}

function Procs-Under([string]$root) {
  $r = $root.TrimEnd('\') + '\'
  @(Get-Process | Where-Object { try { $_.Path -and $_.Path.StartsWith($r, [StringComparison]::OrdinalIgnoreCase) } catch { $false } })
}

if (-not ('UjwWin' -as [type])) {
  Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class UjwWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  public static int CloseAll(uint pid) {
    var hits = new List<IntPtr>();
    EnumWindows((h, l) => { uint p; GetWindowThreadProcessId(h, out p); if (p == pid && IsWindowVisible(h)) hits.Add(h); return true; }, IntPtr.Zero);
    foreach (var h in hits) PostMessage(h, 0x0010, IntPtr.Zero, IntPtr.Zero);
    return hits.Count;
  }
}
'@
}

# Closes Ujwalam running from $root like a user (WM_CLOSE to the studio's windows), then stops what is left.
function Close-Ujwalam([string]$root) {
  $deadline = (Get-Date).AddSeconds(90)
  while ((Get-Date) -lt $deadline -and @(Procs-Under $root).Count -gt 0) {
    foreach ($s in @(Procs-Under $root | Where-Object { $_.ProcessName -like 'ujwalam-studio*' })) { [void][UjwWin]::CloseAll([uint32]$s.Id) }
    Start-Sleep -Seconds 3
  }
  $left = @(Procs-Under $root | ForEach-Object { "$($_.ProcessName) $($_.Id)" })
  Procs-Under $root | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
  return $left
}

# Waits for a launcher log made at or after $since in <data>\core\logs that says the UI is up and the host started.
# Made, not written to (2026-12-17 review): the old studio writes to its own log while it shuts down, and that log
# already holds both lines, so a write time let a studio that never came back count as started again.
function Wait-Ui([string]$data, [datetime]$since) {
  Note "   waiting for the UI ($data)"
  $logs = Join-Path $data 'core\logs'
  $deadline = (Get-Date).AddSeconds($StartTimeoutS)
  $ui = $false; $hostLine = $null; $name = $null
  while ((Get-Date) -lt $deadline) {
    $l = Get-ChildItem $logs -Filter 'launcher-*.log' -ErrorAction SilentlyContinue | Where-Object { $_.CreationTime -ge $since } | Sort-Object CreationTime -Descending | Select-Object -First 1
    if ($l) {
      $name = $l.Name
      $text = Get-Content -LiteralPath $l.FullName -Raw -ErrorAction SilentlyContinue
      if ($text -match '\[studio\] libobs host [^\r\n]*') { $hostLine = $Matches[0] }
      if ($text -match '\[studio\] UI at http://127\.0\.0\.1:\d+/') { $ui = $true }
      if ($ui -and $hostLine) { break }
    }
    Start-Sleep -Seconds 2
  }
  # Keep this start's logs next to the results (the Sandbox and its folders are gone afterwards).
  $script:uiWaits++
  $keep = Join-Path $Out ("logs-{0}" -f $script:uiWaits)
  New-Item -ItemType Directory -Force -Path $keep | Out-Null
  Get-ChildItem $logs -File -ErrorAction SilentlyContinue | Where-Object { $_.LastWriteTime -ge $since } | Copy-Item -Destination $keep -ErrorAction SilentlyContinue
  @{ ui = $ui; host = [bool]($hostLine -and $hostLine -match 'host started'); hostLine = $hostLine; log = $name; logsKept = (Split-Path -Leaf $keep) }
}

function Start-Lnk([string]$lnk) {
  $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
  Start-Process -FilePath $s.TargetPath -ArgumentList $s.Arguments -WorkingDirectory $s.WorkingDirectory | Out-Null
  @{ target = $s.TargetPath; args = $s.Arguments; dir = $s.WorkingDirectory }
}

# Process.WaitForExit, not Start-Process -Wait: that also waits for every process the setup started (it hung here).
function Wait-Exit([string]$exe, [string]$argLine) {
  $p = [Diagnostics.Process]::Start($exe, $argLine)
  $p.WaitForExit()
  Note "   $(Split-Path -Leaf $exe) exit $($p.ExitCode)"
  return $p.ExitCode
}
function Run-Setup([string]$exe, [string]$argLine) { Wait-Exit $exe $argLine }

# Uninstall with the folder's own uninstaller; waits until the uninstall key is gone (the uninstaller runs a copy).
function Run-Uninstall([string]$root, [string]$extra) {
  $u = Join-Path $root 'unins000.exe'
  if (-not (Test-Path -LiteralPath $u)) { return -100 }
  $code = Wait-Exit $u "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART $extra"
  $deadline = (Get-Date).AddSeconds(180)
  while ((Get-Date) -lt $deadline -and ((Test-Path $AppKey) -or (Test-Path -LiteralPath $u))) { Start-Sleep -Seconds 2 }
  Start-Sleep -Seconds 3
  return $code
}

function Hash-Tree([string]$dir) {
  $base = $dir.TrimEnd('\').Length + 1
  $lines = @(Get-ChildItem -LiteralPath $dir -Recurse -Force -File -ErrorAction SilentlyContinue | Sort-Object FullName | ForEach-Object { "{0} {1}" -f $_.FullName.Substring($base), (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash })
  $sha = [Security.Cryptography.SHA256]::Create()
  $all = ($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))) | ForEach-Object { $_.ToString('x2') }) -join ''
  @{ files = $lines.Count; sha256 = $all; lines = $lines }
}
# The same, without the data folder (an install whose data was moved out: the rest must be as it was).
function Hash-NoData([string]$dir) {
  $h = Hash-Tree $dir
  $lines = @($h.lines | Where-Object { -not $_.StartsWith('data\', [StringComparison]::OrdinalIgnoreCase) })
  $sha = [Security.Cryptography.SHA256]::Create()
  @{ files = $lines.Count; sha256 = (($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))) | ForEach-Object { $_.ToString('x2') }) -join '') }
}
# A JSON text that holds this Windows path (JSON writes each \ as \\).
function Run-Value { $v = Get-ItemProperty -Path $RunKey -ErrorAction SilentlyContinue; if ($v -and ($v.PSObject.Properties.Name -contains 'Ujwalam')) { $v.Ujwalam } else { $null } }
function Json-Has([string]$text, [string]$p) { [bool]($text -and $text.Contains($p.Replace('\', '\\'))) }
# A folder with Ujwalam data in it, one or more items of each kind of group (data/install/import-groups.json), and a
# post ledger with absolute paths into it: one into the posting group, one into the clip work folders.
function Make-Source([string]$root) {
  foreach ($d in @('core\posting\packages\p1', 'host', 'core\clips\runs\run1', 'core\clips\runs\run2\posts\c1\youtube', 'core\clips\2026-12-01', 'core\logs', 'odd')) { New-Item -ItemType Directory -Force -Path "$root\data\$d" | Out-Null }
  Set-Content -LiteralPath "$root\data\core\flags.json" -Value '{"a": 1}'
  Set-Content -LiteralPath "$root\data\host\scene.json" -Value '{"scene": 1}'
  Set-Content -LiteralPath "$root\data\core\posting\packages\p1\clip.txt" -Value 'clip'
  Set-Content -LiteralPath "$root\data\core\clips\runs\run1\x.txt" -Value 'work'
  # A clip run whose package the post ledger names (services/posting/index.mjs packageRun): it comes with the posting
  # queue although clip work folders are not ticked (review HIGH 2); a finished clip of the day folder (ticked).
  Set-Content -LiteralPath "$root\data\core\clips\runs\run2\posts\c1\youtube\v.mp4" -Value 'post'
  Set-Content -LiteralPath "$root\data\core\clips\2026-12-01\a.mp4" -Value 'clip'
  @{ version = 1; entries = @{ 'a:youtube' = @{ dir = "$root\data\core\posting\packages\p1" }; 'b:youtube' = @{ dir = "$root\data\core\clips\runs\run2\posts\c1\youtube" } } } | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath "$root\data\core\posting\ledger.json"
  Set-Content -LiteralPath "$root\data\core\logs\l.log" -Value 'log'
  Set-Content -LiteralPath "$root\data\odd\o.txt" -Value 'odd'
  @{ items = @(@{ file = "$root\data\core\posting\packages\p1\clip.txt"; work = "$root\data\core\clips\runs\run1\x.txt" }) } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$root\data\core\posting\posts.json"
}

# Every file on C:\ outside Windows and the mapped folders: path -> "length|last write".
function Snap-Files {
  $h = @{}
  foreach ($top in @(Get-ChildItem C:\ -Force -ErrorAction SilentlyContinue)) {
    if ($top.Name -in @('Windows', 'ujw')) { continue }
    if (-not $top.PSIsContainer) { $h[$top.FullName] = "$($top.Length)|$($top.LastWriteTimeUtc.Ticks)"; continue }
    Get-ChildItem -LiteralPath $top.FullName -Recurse -Force -File -ErrorAction SilentlyContinue | ForEach-Object { $h[$_.FullName] = "$($_.Length)|$($_.LastWriteTimeUtc.Ticks)" }
  }
  $h
}
function Snap-Reg([string]$tag) {
  $set = New-Object 'System.Collections.Generic.HashSet[string]'
  foreach ($k in @('HKCU', 'HKLM\SOFTWARE')) {
    $f = Join-Path $env:TEMP "reg-$tag-$($k.Replace('\', '_')).reg"
    & reg.exe export $k $f /y | Out-Null
    $key = ''
    foreach ($l in [IO.File]::ReadLines($f)) {
      if ($l.StartsWith('[')) { $key = $l; [void]$set.Add($key) } elseif ($l.Trim()) { [void]$set.Add("$key $l") }
    }
    Remove-Item -LiteralPath $f -Force
  }
  , $set
}
function Diff-Files($before, $after) {
  $changed = New-Object System.Collections.ArrayList
  foreach ($k in $after.Keys) { if (-not $before.ContainsKey($k)) { [void]$changed.Add("+ $k") } elseif ($before[$k] -ne $after[$k]) { [void]$changed.Add("~ $k") } }
  foreach ($k in $before.Keys) { if (-not $after.ContainsKey($k)) { [void]$changed.Add("- $k") } }
  @($changed | Sort-Object)
}
function Diff-Reg($before, $after) {
  $d = New-Object System.Collections.ArrayList
  foreach ($l in $after) { if (-not $before.Contains($l)) { [void]$d.Add("+ $l") } }
  foreach ($l in $before) { if (-not $after.Contains($l)) { [void]$d.Add("- $l") } }
  @($d | Sort-Object)
}

# ---- a + e: fresh install into a folder with a space; what changed outside it ----
$f0 = Snap-Files; $r0 = Snap-Reg 'r0'
$aOk = Step 'a-install' {
  $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS=`"desktopicon,startmenu`" /DIR=`"$RootA`" /LOG=`"$Out\a-setup.log`""
  $k = Key
  $c = [ordered]@{
    exit0 = ($code -eq 0)
    startExe = Test-Path "$RootA\ujwalam-start.exe"
    uninstaller = Test-Path "$RootA\unins000.exe"
    shortcuts = (@($Lnks | Where-Object { Test-Path -LiteralPath $_ }).Count -eq 3)
    keyLocation = [bool]($k -and $k.InstallLocation -eq "$RootA\")
    keyVersion = [bool]($k -and $k.DisplayVersion -eq $Version)
    updateFolder = ((Read-Text "$RootA\data\ujwalam.json") -match 'ujw\\\\dist')
    noOldRoot = -not (Test-Path $OldRoot)
    noDefaultRoot = -not (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\Ujwalam'))
    shortcutToRoot = ((Lnk-Target (Join-Path $Desktop 'Ujwalam.lnk')) -eq "$RootA\ujwalam-start.exe")
    noStartWithWindows = ($null -eq (Run-Value))
  }
  $c = Add-Checks $c (One-Folder $RootA)
  @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); key = if ($k) { @{ InstallLocation = $k.InstallLocation; DisplayName = $k.DisplayName; DisplayVersion = $k.DisplayVersion; Publisher = $k.Publisher; DisplayIcon = $k.DisplayIcon } } else { $null } }
}
$f1 = Snap-Files; $r1 = Snap-Reg 'r1'
[void](Step 'e-outside-writes' {
  $fd = Diff-Files $f0 $f1
  $rd = Diff-Reg $r0 $r1
  $rootP = "$RootA\"
  $inRoot = @($fd | Where-Object { $_.Substring(2).StartsWith($rootP, [StringComparison]::OrdinalIgnoreCase) })
  $lnk = @($fd | Where-Object { $Lnks -contains $_.Substring(2) })
  $otherFiles = @($fd | Where-Object { -not $_.Substring(2).StartsWith($rootP, [StringComparison]::OrdinalIgnoreCase) -and -not ($Lnks -contains $_.Substring(2)) })
  $keyName = '[HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Uninstall\{5846DED5-EBCD-485F-80F5-D54947A72EB1}_is1]'
  $appRegs = @($rd | Where-Object { $_.Substring(2).StartsWith($keyName) })
  $otherRegs = @($rd | Where-Object { -not $_.Substring(2).StartsWith($keyName) })
  $otherFiles | Set-Content (Join-Path $Out 'e-other-files.txt')
  $otherRegs | Set-Content (Join-Path $Out 'e-other-registry.txt')
  $appRegs | Set-Content (Join-Path $Out 'e-uninstall-key.txt')
  # Pass: the shortcuts and the key are there, and nothing outside the folder names Ujwalam. Every other change is
  # listed for a look (Windows itself writes in the background).
  $ujwOutside = @($otherFiles + $otherRegs | Where-Object { $_ -match 'ujwalam|5846DED5' })
  @{ ok = ($lnk.Count -eq 3 -and $appRegs.Count -gt 0 -and $ujwOutside.Count -eq 0 -and $inRoot.Count -gt 0); filesInRoot = $inRoot.Count; shortcuts = $lnk; uninstallKeyLines = $appRegs.Count
     otherFiles = $otherFiles.Count; otherRegistry = $otherRegs.Count; ujwalamOutside = $ujwOutside; otherFilesHead = @($otherFiles | Select-Object -First 40); otherRegistryHead = @($otherRegs | Select-Object -First 40) }
})
if ($aOk) {
  [void](Step 'a-first-start' {
    $t0 = Get-Date
    $sc = Start-Lnk (Join-Path $Desktop 'Ujwalam.lnk')
    $w = Wait-Ui "$RootA\data" $t0
    Start-Sleep -Seconds 15
    Save-Screenshot 'a-first-start.png'
    $running = @(Procs-Under $RootA | ForEach-Object { $_.ProcessName })
    $left = Close-Ujwalam $RootA
    Get-ChildItem "$RootA\data" -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName.Substring($RootA.Length) } | Set-Content (Join-Path $Out 'a-data-files.txt')
    $c = [ordered]@{ ui = $w.ui; host = $w.host; dataInChosenFolder = Test-Path "$RootA\data\core"; profileMade = Test-Path "$RootA\data\profile.local.json"; noOldRoot = -not (Test-Path $OldRoot) }
    @{ ok = (@(Fails $c).Count -eq 0); checks = $c; failed = (Fails $c); shortcut = $sc; launcherLog = $w.log; hostLine = $w.hostLine; running = $running; leftAfterClose = $left }
  })
  # ---- d1: uninstall, keep settings (the default) ----
  [void](Step 'd1-uninstall-keep' {
    Set-Content -LiteralPath "$RootA\data\core\marker-d1.txt" -Value 'keep me'
    $code = Run-Uninstall $RootA ''
    $left = @(Get-ChildItem -LiteralPath $RootA -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    $c = [ordered]@{ exit0 = ($code -eq 0); keyGone = -not (Test-Path $AppKey); shortcutsGone = (@($Lnks | Where-Object { Test-Path -LiteralPath $_ }).Count -eq 0)
      onlyDataLeft = (($left -join ',') -eq 'data'); markerKept = ((Read-Text "$RootA\data\core\marker-d1.txt") -eq 'keep me') }
    $f2 = Snap-Files
    $leftOutside = @(Diff-Files $f0 $f2 | Where-Object { $_ -match 'ujwalam' -and -not $_.Substring(2).StartsWith("$RootA\", [StringComparison]::OrdinalIgnoreCase) })
    $c.nothingLeftOutside = ($leftOutside.Count -eq 0)
    @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); leftInRoot = $left; leftOutside = $leftOutside }
  })
  # ---- r: a new install into the folder that uninstall left with the settings: accepted, the settings are used ----
  [void](Step 'r-reinstall-kept-data' {
    $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootA`" /LOG=`"$Out\r-setup.log`""
    $c = [ordered]@{ exit0 = ($code -eq 0); markerKept = ((Read-Text "$RootA\data\core\marker-d1.txt") -eq 'keep me'); keyThere = (Test-Path $AppKey) }
    $c = Add-Checks $c (One-Folder $RootA)
    $code2 = Run-Uninstall $RootA ''
    $left = @(Get-ChildItem -LiteralPath $RootA -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    $c['uninstalledAgain'] = ($code2 -eq 0 -and -not (Test-Path $AppKey))
    $c['onlyDataLeft'] = (($left -join ',') -eq 'data')
    @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); leftInRoot = $left }
  })
}

# ---- m: an install of 1.0.3 (version folders, current.txt) changed to one folder by the new setup ----
[void](Step 'm-migrate-103' {
  $code0 = Run-Setup $Prev "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootM`" /LOG=`"$Out\m-setup-prev.log`""
  $prevVer = Read-Text "$RootM\current.txt"
  $prevHad = [bool]($prevVer -and (Test-Path -LiteralPath "$RootM\$prevVer\release.json"))
  # An older version folder kept to go back to, as 1.0.3 leaves one after an update, and the user's own things.
  New-Item -ItemType Directory -Force -Path "$RootM\1.0.2", "$RootM\data\core", "$RootM\notes" | Out-Null
  Set-Content -LiteralPath "$RootM\1.0.2\release.json" -Value '{"version": "1.0.2"}'
  Set-Content -LiteralPath "$RootM\previous.txt" -Value '1.0.2'
  Set-Content -LiteralPath "$RootM\data\core\marker-m.txt" -Value 'kept over the change'
  Set-Content -LiteralPath "$RootM\notes\mine.txt" -Value 'mine'
  @(Get-ChildItem -LiteralPath $RootM -Force | ForEach-Object { $_.Name }) | Set-Content (Join-Path $Out 'm-before.txt')
  $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootM`" /LOG=`"$Out\m-setup.log`""
  @(Get-ChildItem -LiteralPath $RootM -Force | ForEach-Object { $_.Name }) | Set-Content (Join-Path $Out 'm-after.txt')
  $k = Key
  $c = [ordered]@{
    prevExit0 = ($code0 -eq 0)
    prevHadVersionFolder = $prevHad
    exit0 = ($code -eq 0)
    prevFolderGone = [bool]($prevVer -and -not (Test-Path -LiteralPath "$RootM\$prevVer"))
    olderFolderGone = -not (Test-Path -LiteralPath "$RootM\1.0.2")
    dataKept = ((Read-Text "$RootM\data\core\marker-m.txt") -eq 'kept over the change')
    ownFolderKept = ((Read-Text "$RootM\notes\mine.txt") -eq 'mine')
    keyVersion = [bool]($k -and $k.DisplayVersion -eq $Version)
    keyLocation = [bool]($k -and $k.InstallLocation -eq "$RootM\")
    shortcutToRoot = ((Lnk-Target (Join-Path $StartMenu 'Ujwalam.lnk')) -eq "$RootM\ujwalam-start.exe")
  }
  $c = Add-Checks $c (One-Folder $RootM)
  $t0 = Get-Date
  [void](Start-Lnk (Join-Path $StartMenu 'Ujwalam.lnk'))
  $w = Wait-Ui "$RootM\data" $t0
  $c['ui'] = $w.ui; $c['host'] = $w.host
  $leftRunning = Close-Ujwalam $RootM
  $code2 = Run-Uninstall $RootM ''
  $left = @(Get-ChildItem -LiteralPath $RootM -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name } | Sort-Object)
  $c['uninstalled'] = ($code2 -eq 0 -and -not (Test-Path $AppKey))
  $c['dataAndOwnFolderLeft'] = (($left -join ',') -eq 'data,notes')
  @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; prevVersion = $prevVer; checks = $c; failed = (Fails $c); launcherLog = $w.log; leftAfterClose = $leftRunning; leftAfterUninstall = $left }
})

# ---- b: the old setup's install, then the new installer's wizard into another folder: the earlier install is found,
# a fresh copy, its data moved (Move is the default, D483) ----
$oldHash = $null
$script:oldHashAfterB = $null
$bOk = Step 'b-old-install' {
  $dl = Join-Path $env:USERPROFILE 'Downloads'
  New-Item -ItemType Directory -Force -Path $dl | Out-Null
  $copy = Join-Path $dl (Split-Path -Leaf $Old)
  Copy-Item -LiteralPath $Old -Destination $copy
  $p = Start-Process -FilePath $copy -ArgumentList '--install', '--quiet' -PassThru -RedirectStandardOutput (Join-Path $Out 'b-old-setup.log') -WindowStyle Hidden
  $null = $p.Handle # without the handle cached, ExitCode stays empty
  $p.WaitForExit()
  New-Item -ItemType Directory -Force -Path "$OldRoot\data\core" | Out-Null
  Set-Content -LiteralPath "$OldRoot\data\core\marker-b.txt" -Value 'from the old install'
  # A real profile, as a first start makes it (a's, kept by d1): the studio refuses to start on an incomplete one.
  if (-not (Test-Path "$OldRoot\data\profile.local.json")) { Copy-Item -LiteralPath "$RootA\data\profile.local.json" -Destination "$OldRoot\data\profile.local.json" }
  $cfgFile = "$OldRoot\data\ujwalam.json"
  $cfg = if (Test-Path $cfgFile) { Get-Content $cfgFile -Raw | ConvertFrom-Json } else { New-Object psobject }
  $cfg | Add-Member -NotePropertyName profile -NotePropertyValue "$OldRoot\data\profile.local.json" -Force
  $cfg | ConvertTo-Json | Set-Content -LiteralPath $cfgFile
  $script:oldHash = Hash-Tree $OldRoot
  $script:oldHash.lines | Set-Content (Join-Path $Out 'b-old-hash-before.txt')
  $c = [ordered]@{ exit0 = ($p.ExitCode -eq 0); current = ((Read-Text "$OldRoot\current.txt") -eq '1.0.1'); oldSetupShortcut = Test-Path (Join-Path $StartMenu 'Ujwalam setup (update, repair, uninstall).lnk') }
  @{ ok = (@(Fails $c).Count -eq 0); exitCode = $p.ExitCode; checks = $c; failed = (Fails $c); oldFiles = $script:oldHash.files; oldSha256 = $script:oldHash.sha256 }
}
if ($bOk) {
  # ---- f: the 1.0.1 studio's "Update available" runs a newer setup exe hidden with the old setup's arguments ----
  [void](Step 'f-old-updater-args' {
    $p = New-Object Diagnostics.ProcessStartInfo $New, "--update --quiet --next-start --install-root `"$OldRoot`""
    $p.UseShellExecute = $false; $p.CreateNoWindow = $true; $p.WindowStyle = 'Hidden'
    $proc = [Diagnostics.Process]::Start($p)
    $exited = $proc.WaitForExit(120000)
    if (-not $exited) { $proc.Kill() }
    $after = Hash-Tree $OldRoot
    $c = [ordered]@{ exitedQuickly = $exited; exit15 = ($exited -and $proc.ExitCode -eq 15); noKey = -not (Test-Path $AppKey)
      noDefaultRoot = -not (Test-Path (Join-Path $env:LOCALAPPDATA 'Programs\Ujwalam')); oldUnchanged = ($after.sha256 -eq $script:oldHash.sha256) }
    @{ ok = (@(Fails $c).Count -eq 0); exitCode = $(if ($exited) { $proc.ExitCode } else { $null }); checks = $c; failed = (Fails $c) }
  })
  $bInstalled = Step 'b-wizard-move-settings' {
    $oldNoData = Hash-NoData $OldRoot
    New-Item -ItemType Directory -Force -Path $RootB | Out-Null # an empty folder: the wizard accepts it without a question
    $shell = New-Object -ComObject WScript.Shell
    Add-Type -AssemblyName System.Windows.Forms
    $t0 = Get-Date
    $p = Start-Process -FilePath $New -ArgumentList "/LOG=`"$Out\b-setup.log`"" -PassThru
    $title = 'Setup - Ujwalam'
    $pages = New-Object System.Collections.ArrayList
    function Page([string]$shot, [string]$keys) {
      for ($i = 0; $i -lt 30 -and -not $shell.AppActivate($title); $i++) { Start-Sleep -Seconds 1 }
      Start-Sleep -Seconds 2
      Save-Screenshot $shot
      [void]$pages.Add($shot)
      [Windows.Forms.SendKeys]::SendWait($keys)
      Start-Sleep -Seconds 3
    }
    Start-Sleep -Seconds 8
    # Welcome, earlier installs (the old setup's folder: only "Install a fresh copy in another folder"), folder, what to
    # bring over (Move, the default groups; Setup measures the old data first), options, ready, finish.
    Page 'b-1-welcome.png' '{ENTER}'
    Page 'b-2-earlier-installs.png' '{ENTER}'
    Page 'b-3-folder.png' ('^a' + $RootB + '{ENTER}')
    Start-Sleep -Seconds 10
    Page 'b-4-bring-over.png' '{ENTER}'
    Page 'b-5-options.png' '{ENTER}'
    Page 'b-6-ready.png' '{ENTER}'
    $deadline = (Get-Date).AddSeconds(900)
    while ((Get-Date) -lt $deadline -and -not (((Read-Text "$RootB\install.log") -match 'updateFolder') -and (Test-Path "$RootB\unins000.exe"))) { Start-Sleep -Seconds 3 }
    Start-Sleep -Seconds 10
    Page 'b-7-finish.png' '{ENTER}'
    $wizard = $true
    if (-not $p.WaitForExit(120000)) { $wizard = $false; Note 'wizard did not finish: stopped, silent install instead'; Get-Process | Where-Object { $_.ProcessName -like 'Ujwalam-Setup*' } | Stop-Process -Force -ErrorAction SilentlyContinue }
    if (-not (Test-Path -LiteralPath "$RootB\program\release.json")) {
      $wizard = $false
      [void](Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootB`" /LOG=`"$Out\b-setup-silent.log`"")
      [void](Start-Lnk (Join-Path $StartMenu 'Ujwalam.lnk'))
    }
    $w = Wait-Ui "$RootB\data" $t0
    Start-Sleep -Seconds 10
    Save-Screenshot 'b-8-first-start.png'
    $left = Close-Ujwalam $RootB
    $after = Hash-Tree $OldRoot
    $after.lines | Set-Content (Join-Path $Out 'b-old-hash-after.txt')
    $script:oldHashAfterB = $after
    $k = Key
    $cfg = Read-Text "$RootB\data\ujwalam.json"
    $setupLog = Read-Text "$Out\b-setup.log"
    $installLog = Read-Text "$RootB\install.log"
    $c = [ordered]@{
      wizardClickedThrough = $wizard
      installed = (Test-Path -LiteralPath "$RootB\program\release.json")
      earlierInstallFound = [bool]($setupLog -and $setupLog.Contains("earlier install found: $OldRoot (old"))
      markerMoved = ((Read-Text "$RootB\data\core\marker-b.txt") -eq 'from the old install' -and -not (Test-Path -LiteralPath "$OldRoot\data\core\marker-b.txt"))
      profileMoved = Test-Path "$RootB\data\profile.local.json"
      profileRepointed = (Json-Has $cfg "$RootB\data\profile.local.json")
      noOldPathInConfig = -not (Json-Has $cfg $OldRoot)
      everyItemDone = [bool]($installLog -and $installLog -match 'data brought over: \d+ done, 0 partly' -and $installLog -match ' 0 failed')
      journalGone = -not (Test-Path -LiteralPath "$RootB\ujwalam-import.json")
      ui = $w.ui; host = $w.host
      keyLocation = [bool]($k -and $k.InstallLocation -eq "$RootB\")
      oldProgramUnchanged = ((Hash-NoData $OldRoot).sha256 -eq $oldNoData.sha256)
      oldStill101 = ((Read-Text "$OldRoot\current.txt") -eq '1.0.1')
    }
    $c = Add-Checks $c (One-Folder $RootB)
    @{ ok = (@(Fails $c).Count -eq 0); checks = $c; failed = (Fails $c); pages = $pages; config = $cfg; launcherLog = $w.log; leftAfterClose = $left; oldSha256After = $after.sha256 }
  }
  # ---- c: update while Ujwalam runs, the way the studio's "Update available" does ----
  # c and d2 need only the install from b, not every b check passing (so one failed check still shows c and d2).
  if (Test-Path -LiteralPath "$RootB\program\release.json") {
    # ---- g: the update started from the studio's own code, by a Node process inside the install folder (review M1):
    # the installer is that process's child; it must not be closed or killed with it, and must finish ----
    [void](Step 'g-studio-update' {
      Set-Content -LiteralPath "$RootB\data\core\marker-g.txt" -Value 'kept over the studio update'
      $upd = 'C:\upd'
      New-Item -ItemType Directory -Force -Path $upd | Out-Null
      # The +1 test setup under a newer version name, as a build folder would hold it (name and .sha256 are what the
      # studio checks; it installs $Plus1Version into the same program folder, in place).
      $exe = Join-Path $upd $UpdName
      Copy-Item -LiteralPath $Plus1 -Destination $exe -Force
      $h = (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash.ToLowerInvariant()
      Set-Content -LiteralPath "$exe.sha256" -Value "$h  $UpdName" -Encoding ASCII
      $t0 = Get-Date
      [void](Start-Lnk (Join-Path $StartMenu 'Ujwalam.lnk'))
      $w0 = Wait-Ui "$RootB\data" $t0
      $before = @(Procs-Under $RootB | ForEach-Object { $_.Id })
      $studio = @(Procs-Under $RootB | Where-Object { $_.ProcessName -like 'ujwalam-studio*' } | Select-Object -First 1)
      $studioPid = if ($studio.Count) { $studio[0].Id } else { 0 }
      $node = Join-Path $RootB 'program\runtime\node\node.exe'
      $sim = Join-Path $PSScriptRoot 'studio-update-sim.mjs'
      $answerFile = Join-Path $Out 'g-answer.json'
      $tempBefore = @(Get-ChildItem $env:TEMP -Filter 'Setup Log*.txt' -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
      $t1 = Get-Date
      $p = Start-Process -FilePath $node -ArgumentList $sim, '--install-dir', "`"$RootB\program`"", '--update-dir', $upd, '--out', "`"$answerFile`"", '--studio-pid', $studioPid -WorkingDirectory "$RootB\program" -PassThru -WindowStyle Hidden
      $null = $p.Handle
      # Wait for the setup the simulated server started (by its file name) to start and to end.
      $deadline = (Get-Date).AddSeconds(60)
      while ((Get-Date) -lt $deadline -and -not (Get-Process | Where-Object { $_.ProcessName -like "Ujwalam-Setup-$Higher*" })) { Start-Sleep -Milliseconds 500 }
      $setupSeen = [bool](Get-Process | Where-Object { $_.ProcessName -like "Ujwalam-Setup-$Higher*" })
      $deadline = (Get-Date).AddSeconds(900)
      while ((Get-Date) -lt $deadline -and (Get-Process | Where-Object { $_.ProcessName -like "Ujwalam-Setup-$Higher*" -or $_.ProcessName -like "Ujwalam-Setup-$Higher*.tmp" -or ($_.Path -and $_.Path -like "$env:TEMP\is-*") })) { Start-Sleep -Seconds 2 }
      $w1 = Wait-Ui "$RootB\data" $t1
      $simGone = $p.HasExited
      $log = Get-ChildItem $env:TEMP -Filter 'Setup Log*.txt' -ErrorAction SilentlyContinue | Where-Object { $tempBefore -notcontains $_.FullName } | Sort-Object LastWriteTime -Descending | Select-Object -First 1
      $logText = ''
      if ($log) { Copy-Item -LiteralPath $log.FullName -Destination (Join-Path $Out 'g-setup.log'); $logText = Get-Content -LiteralPath $log.FullName -Raw }
      $answer = if (Test-Path $answerFile) { Get-Content $answerFile -Raw | ConvertFrom-Json } else { $null }
      $afterIds = @(Procs-Under $RootB | ForEach-Object { $_.Id })
      $oldStillThere = @($before | Where-Object { $afterIds -contains $_ })
      Start-Sleep -Seconds 10
      Save-Screenshot 'g-after-update.png'
      $left = Close-Ujwalam $RootB
      $k = Key
      $c = [ordered]@{
        wasRunning = ($w0.ui -and $before.Count -gt 0 -and $studioPid -gt 0)
        accepted = [bool]($answer -and $answer.status -eq 202)
        setupStarted = $setupSeen
        setupSucceeded = ($logText -match 'Installation process succeeded')
        keyVersion = [bool]($k -and $k.DisplayVersion -eq $Plus1Version)
        sameFolder = [bool]($k -and $k.InstallLocation -eq "$RootB\")
        markerGKept = ((Read-Text "$RootB\data\core\marker-g.txt") -eq 'kept over the studio update')
        markerBKept = ((Read-Text "$RootB\data\core\marker-b.txt") -eq 'from the old install')
        oldProcessesClosed = ($oldStillThere.Count -eq 0)
        simServerEnded = $simGone
        startedAgain = ($w1.ui -and $w1.host)
        studioStartedBySetup = ($logText -match 'Ujwalam is started') -and ($logText -notmatch 'Ujwalam is not started')
        postingStartedBySetup = ($logText -match 'the posting monitor is started')
      }
      $c = Add-Checks $c (One-Folder $RootB)
      @{ ok = (@(Fails $c).Count -eq 0); checks = $c; failed = (Fails $c); answer = $answer; leftAfterClose = $left; launcherLogAfter = $w1.log; setupLog = [bool]$log }
    })
    [void](Step 'c-upgrade-running' {
      Set-Content -LiteralPath "$RootB\data\core\marker-c.txt" -Value 'kept over the update'
      # A file the new version does not have: an update in place must not leave it behind (D481).
      Set-Content -LiteralPath "$RootB\program\stale-marker.txt" -Value 'from the version before'
      $t0 = Get-Date
      [void](Start-Lnk (Join-Path $StartMenu 'Ujwalam.lnk'))
      $w0 = Wait-Ui "$RootB\data" $t0
      $before = @(Procs-Under $RootB | ForEach-Object { $_.Id })
      $t1 = Get-Date
      $code = Run-Setup $Plus1 "/SILENT /SUPPRESSMSGBOXES /NORESTART /CLOSEAPPLICATIONS /STARTAFTER /NOCOPY /DIR=`"$RootB`" /LOG=`"$Out\c-setup.log`""
      $w1 = Wait-Ui "$RootB\data" $t1
      $afterIds = @(Procs-Under $RootB | ForEach-Object { $_.Id })
      $oldStillThere = @($before | Where-Object { $afterIds -contains $_ })
      Start-Sleep -Seconds 10
      Save-Screenshot 'c-after-update.png'
      $left = Close-Ujwalam $RootB
      $k = Key
      $c = [ordered]@{
        wasRunning = ($w0.ui -and $before.Count -gt 0)
        exit0 = ($code -eq 0)
        keyVersion = [bool]($k -and $k.DisplayVersion -eq $Plus1Version)
        sameFolder = [bool]($k -and $k.InstallLocation -eq "$RootB\")
        markerCKept = ((Read-Text "$RootB\data\core\marker-c.txt") -eq 'kept over the update')
        markerBKept = ((Read-Text "$RootB\data\core\marker-b.txt") -eq 'from the old install')
        staleFileGone = -not (Test-Path -LiteralPath "$RootB\program\stale-marker.txt")
        oldProcessesClosed = ($oldStillThere.Count -eq 0)
        startedAgain = ($w1.ui -and $w1.host)
        studioStartedBySetup = ((Read-Text "$Out\c-setup.log") -match 'Ujwalam is started') -and ((Read-Text "$Out\c-setup.log") -notmatch 'Ujwalam is not started')
        postingStartedBySetup = ((Read-Text "$Out\c-setup.log") -match 'the posting monitor is started')
        earlierInstallFound = ((Read-Text "$Out\c-setup.log") -match [regex]::Escape("earlier install found: $RootB (ours"))
      }
      $c = Add-Checks $c (One-Folder $RootB)
      @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); leftAfterClose = $left; launcherLogAfter = $w1.log }
    })
    # ---- d2: uninstall and delete the settings ----
    [void](Step 'd2-uninstall-delete' {
      $code = Run-Uninstall $RootB '/DELETEDATA'
      $after = Hash-Tree $OldRoot
      $c = [ordered]@{ exit0 = ($code -eq 0); folderGone = -not (Test-Path -LiteralPath $RootB); keyGone = -not (Test-Path $AppKey)
        shortcutsGone = (@($Lnks | Where-Object { Test-Path -LiteralPath $_ }).Count -eq 0)
        oldUnchanged = ($script:oldHashAfterB -and $after.sha256 -eq $script:oldHashAfterB.sha256); oldShortcutKept = Test-Path (Join-Path $StartMenu 'Ujwalam setup (update, repair, uninstall).lnk') }
      $leftover = @(Get-ChildItem -LiteralPath $RootB -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName })
      @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); leftover = $leftover }
    })
  }
}

# ---- i: a fresh copy in a new folder, the data moved from another Ujwalam folder by the command-line choices (D483):
# the default groups move (the finished clips too), clip work folders and logs stay except the run a queued post uses
# (review HIGH 2), the post ledger points at the new folder. /DIR= wins over the registered install (review HIGH 1) ----
$iOk = Step 'i-fresh-copy-move' {
  Make-Source $RootS
  $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootI`" /IMPORTFROM=`"$RootS`" /IMPORT=move /LOG=`"$Out\i-setup.log`""
  $ledger = Read-Text "$RootI\data\core\posting\posts.json"
  $k = Key
  $c = [ordered]@{
    exit0 = ($code -eq 0)
    settingsMoved = ((Test-Path "$RootI\data\core\flags.json") -and -not (Test-Path "$RootS\data\core\flags.json"))
    scenesMoved = ((Test-Path "$RootI\data\host\scene.json") -and -not (Test-Path "$RootS\data\host\scene.json"))
    postingMoved = ((Test-Path "$RootI\data\core\posting\packages\p1\clip.txt") -and -not (Test-Path "$RootS\data\core\posting\packages\p1\clip.txt"))
    otherMoved = ((Test-Path "$RootI\data\odd\o.txt") -and -not (Test-Path "$RootS\data\odd\o.txt"))
    clipWorkLeft = ((Test-Path "$RootS\data\core\clips\runs\run1\x.txt") -and -not (Test-Path "$RootI\data\core\clips\runs\run1"))
    queuedRunMoved = ((Test-Path "$RootI\data\core\clips\runs\run2\posts\c1\youtube\v.mp4") -and -not (Test-Path "$RootS\data\core\clips\runs\run2"))
    finishedClipsMoved = ((Test-Path "$RootI\data\core\clips\2026-12-01\a.mp4") -and -not (Test-Path "$RootS\data\core\clips\2026-12-01"))
    ledgerRunRepointed = (Json-Has (Read-Text "$RootI\data\core\posting\ledger.json") "$RootI\data\core\clips\runs\run2\posts\c1\youtube")
    logsLeft = ((Test-Path "$RootS\data\core\logs\l.log") -and -not (Test-Path "$RootI\data\core\logs\l.log"))
    ledgerRepointed = (Json-Has $ledger "$RootI\data\core\posting\packages\p1\clip.txt")
    ledgerLeftPathKept = (Json-Has $ledger "$RootS\data\core\clips\runs\run1\x.txt")
    journalGone = -not (Test-Path -LiteralPath "$RootI\ujwalam-import.json")
    keyLocation = [bool]($k -and $k.InstallLocation -eq "$RootI\")
  }
  $c = Add-Checks $c (One-Folder $RootI)
  @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); ledger = $ledger }
}

# ---- j: the same with Copy and two chosen groups: the source is not changed at all ----
[void](Step 'j-fresh-copy-copy' {
  Make-Source $RootS2
  $before = Hash-Tree $RootS2
  $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /DIR=`"$RootJ`" /IMPORTFROM=`"$RootS2`" /IMPORT=copy /GROUPS=settings,posting /LOG=`"$Out\j-setup.log`""
  $ledger = Read-Text "$RootJ\data\core\posting\posts.json"
  $c = [ordered]@{
    exit0 = ($code -eq 0)
    sourceUnchanged = ((Hash-Tree $RootS2).sha256 -eq $before.sha256)
    settingsCopied = Test-Path "$RootJ\data\core\flags.json"
    postingCopied = Test-Path "$RootJ\data\core\posting\packages\p1\clip.txt"
    queuedRunCopied = Test-Path "$RootJ\data\core\clips\runs\run2\posts\c1\youtube\v.mp4"
    clipsNotChosen = -not (Test-Path "$RootJ\data\core\clips\2026-12-01")
    scenesNotChosen = -not (Test-Path "$RootJ\data\host")
    otherNotChosen = -not (Test-Path "$RootJ\data\odd")
    ledgerRepointed = (Json-Has $ledger "$RootJ\data\core\posting\packages\p1\clip.txt")
  }
  $c = Add-Checks $c (One-Folder $RootJ)
  $code2 = Run-Uninstall $RootJ '/DELETEDATA'
  $c['uninstalled'] = ($code2 -eq 0 -and -not (Test-Path -LiteralPath $RootJ))
  @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c) }
})

if ($iOk -or (Test-Path -LiteralPath "$RootI\program\release.json")) {
  # ---- k: repair: the program files are put back, the data is not touched ----
  [void](Step 'k-repair' {
    Remove-Item -LiteralPath "$RootI\program\tools\package\import-groups.mjs" -Force
    Set-Content -LiteralPath "$RootI\program\stale-marker.txt" -Value 'not part of the program'
    Set-Content -LiteralPath "$RootI\data\core\marker-k.txt" -Value 'kept over the repair'
    $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /REPAIR /NOCOPY /DIR=`"$RootI`" /LOG=`"$Out\k-setup.log`""
    $k = Key
    $c = [ordered]@{
      exit0 = ($code -eq 0)
      fileBack = Test-Path "$RootI\program\tools\package\import-groups.mjs"
      staleGone = -not (Test-Path "$RootI\program\stale-marker.txt")
      dataKept = (((Read-Text "$RootI\data\core\marker-k.txt") -eq 'kept over the repair') -and (Test-Path "$RootI\data\core\flags.json"))
      loggedAsRepair = ((Read-Text "$RootI\install.log") -match 'repair')
      keyLocation = [bool]($k -and $k.InstallLocation -eq "$RootI\")
    }
    $c = Add-Checks $c (One-Folder $RootI)
    @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c) }
  })
  # ---- l: "Start Ujwalam when Windows starts" on, then an uninstall that removes only the logs and clip work folders
  # (and the start entry) ----
  [void](Step 'l-startup-uninstall-groups' {
    $code = Run-Setup $New "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOCOPY /MERGETASKS=`"startup`" /DIR=`"$RootI`" /LOG=`"$Out\l-setup.log`""
    $run = Run-Value
    New-Item -ItemType Directory -Force -Path "$RootI\data\core\logs", "$RootI\data\core\clips\runs\run9" | Out-Null
    Set-Content -LiteralPath "$RootI\data\core\logs\l2.log" -Value 'log'
    Set-Content -LiteralPath "$RootI\data\core\clips\runs\run9\y.txt" -Value 'work'
    $code2 = Run-Uninstall $RootI '/DELETEGROUPS=logs,clipwork'
    $left = @(Get-ChildItem -LiteralPath $RootI -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
    $c = [ordered]@{
      exit0 = ($code -eq 0)
      startEntry = [bool]($run -and $run.Contains("$RootI\ujwalam-start.exe"))
      uninstalled = ($code2 -eq 0 -and -not (Test-Path $AppKey))
      startEntryGone = ($null -eq (Run-Value))
      logsRemoved = -not (Test-Path "$RootI\data\core\logs")
      clipWorkRemoved = -not (Test-Path "$RootI\data\core\clips\runs\run9")
      queuedRunKept = Test-Path "$RootI\data\core\clips\runs\run2\posts\c1\youtube\v.mp4"
      settingsKept = Test-Path "$RootI\data\core\flags.json"
      scenesKept = Test-Path "$RootI\data\host\scene.json"
      postingKept = Test-Path "$RootI\data\core\posting\packages\p1\clip.txt"
      onlyDataLeft = (($left -join ',') -eq 'data')
    }
    @{ ok = (@(Fails $c).Count -eq 0); exitCode = $code; checks = $c; failed = (Fails $c); startEntry = $run; leftInRoot = $left }
  })
}

$all = [ordered]@{ finished = (Get-Date).ToString('o'); steps = $steps; ok = (@($steps | Where-Object { -not $_.ok }).Count -eq 0 -and $steps.Count -eq 16) }
$all | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $Out 'results.json') -Encoding UTF8
@{ ok = $all.ok } | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $Out 'done.json') -Encoding UTF8
if (-not $KeepOpen) { shutdown.exe /s /t 5 }

; SPDX-License-Identifier: GPL-3.0-or-later
; Ujwalam installer (Inno Setup 6, 2026-12-04; built by tools/package/inno-setup.mjs, never by hand). A normal Windows
; installer for one user, no admin rights. Listed in Settings > Apps, where it is uninstalled.
; Wizard (D483, 2026-12-05; Back and Next on every page):
;   1. Welcome: version, what is new in it, space needed.
;   2. Earlier installs (only when one is found): the install this AppId points at, the old setup's folder
;      %LOCALAPPDATA%\Ujwalam (1.0.1), and any folder the user adds with "Add a folder...". Each with its folder, version
;      and data size. Choices: "Update this install" / "Install a fresh copy in another folder" / "Repair this install".
;      An import an earlier Setup stopped half way is offered to be finished here.
;   3. Install folder: always shown (D482), free space shown by Windows' own page; the folder checks of FolderProblem.
;   4. What to bring over (only for a fresh copy, when the new folder has no data folder yet): Move (default) or Copy,
;      and one tick box per group of data/install/import-groups.json, with its size and what leaving it out means.
;   5. Options (Tasks): desktop shortcut, Start menu entries, start with Windows.
;   6. Ready: a summary; Next is refused when the drive has too little free space.
;   7. Installing: closing Ujwalam, program files, bringing the data over item by item, finishing.
;   8. Finish: "Start Ujwalam now", "Open the install log", "Show what changed".
; Uninstall asks: keep all data (default) or remove the groups the user ticks (never anything outside {app}).
;
; Layout of the folder the user picks (<root>): one folder, updated in place (1.0.4 on, D481; 1.0.2 and 1.0.3 kept
; each version in its own folder <root>\<version>\ with current.txt/previous.txt):
;   <root>\program\         this build. Each install first moves the old program folder aside (<root>\.setup-old-program,
;                           which fails while a file in it is open), copies the new one, then deletes the old copy: no
;                           file of an older version is left behind. A failed or cancelled install puts the old one back.
;                           A repair is the same as an update: program\ again, data\ not touched.
;   <root>\ujwalam-install.json   the one-folder marker (services/common/install-root.mjs INSTALL_MARKER)
;   <root>\ujwalam-start.exe, Ujwalam.cmd, ujwalam.ico   the start program the shortcuts run
;   <root>\ujwalam-posting.exe   the posting monitor's tray program (D540 M1: posts on schedule while the studio is
;                           closed; started at sign-in by this user's Run value "Ujwalam posting")
;   <root>\data\            the user's settings, projects and history (made by the app; Setup never overwrites it).
;                           The program's own data files are in <root>\program\data\, never here.
;   <root>\ujwalam-import.json   the journal of a data move or copy until it is finished (tools/package/import-groups.mjs)
; Setup owns only these names in <root> (and unins000.*, install.log); it never deletes by wildcard in <root>.
; A 1.0.2/1.0.3 root is changed to this layout by the after-install step (tools/package/inno-post.mjs): its version
; folders, current.txt and previous.txt are removed, data\ is kept. Going back a version = run the older setup (1.0.4
; or newer; 1.0.3 and older refuse this folder, nothing changes). The app finds <root> from where its files are
; (services/common/install-root.mjs). Setup itself never writes into the old install in %LOCALAPPDATA%\Ujwalam; only
; the after-install step moves the items the user ticked out of its data folder (or copies them, when asked).
;
; Defines (ISCC /D...): AppVersion (X.Y.Z, or X.Y.Z+N for a test build), NumVersion (X.Y.Z.B for the exe's version
; info), Stage (the staged build), IconFile, OutDir, OutName, Generated (the Pascal include inno-setup.mjs writes:
; groups, what's new, program size), ChangelogName (this build's changelog file in program\).
;
; Command line extras (besides Inno's own /SILENT, /VERYSILENT, /DIR=, /CLOSEAPPLICATIONS, /SUPPRESSMSGBOXES, /TASKS=,
; /MERGETASKS=): a silent run updates in place and brings no data over unless asked:
;   /IMPORTFROM="<folder>"  bring data over from the Ujwalam in that folder (its data folder)
;   /IMPORT=move|copy|none  how (default copy; none = nothing)
;   /GROUPS=id,id           which groups (data/install/import-groups.json ids; default: the ones ticked by default)
;   /NOCOPY                 bring nothing over (the same as /IMPORT=none; the studio's update passes it)
;   /STARTUP                start Ujwalam when Windows starts (the same as /MERGETASKS="startup")
;   /REPAIR                 noted in the install log as a repair (an update in place is one)
;   /STARTAFTER             start Ujwalam when a silent install ends (the studio's "Update available" button); only
;                           when the after-install step ended well and no data move is half done
;   /RESUME                 finish a data move or copy an earlier Setup stopped half way (a silent run leaves it as it
;                           is without this; the wizard offers it with a tick box)
;   /DIR= always wins in a silent run: the earlier installs page is never used then (review HIGH 1).
;   Without /IMPORTFROM and /NOCOPY, a silent first install next to the old setup's folder copies its default groups
;   (the 1.0.4 behaviour; that folder is only read). A silent import is refused when the drive has too little space.
;   uninstaller: /DELETEDATA      also delete the whole data folder in a silent uninstall (asked otherwise; default keep)
;                /DELETEGROUPS=id,id   delete only those groups of the data folder in a silent uninstall

#ifndef AppVersion
  #error AppVersion is not defined (build with tools/package/inno-setup.mjs)
#endif
#ifndef Generated
  #error Generated is not defined (build with tools/package/inno-setup.mjs)
#endif
#ifndef ChangelogName
  #define ChangelogName "CHANGELOG-1.0.md"
#endif
; D540 M1 posting monitor: its tray program and its Run value (services/posting/monitor-autostart.mjs TRAY_EXE, RUN_VALUE)
#define PostingExe "ujwalam-posting.exe"
#define PostingRunValue "Ujwalam posting"

[Setup]
; Never change AppId: upgrades and Settings > Apps find the install by it (services/common/install-root.mjs APP_ID).
AppId={{5846DED5-EBCD-485F-80F5-D54947A72EB1}
AppName=Ujwalam
AppVersion={#AppVersion}
AppVerName=Ujwalam {#AppVersion}
AppPublisher=Ujwalam
VersionInfoVersion={#NumVersion}
VersionInfoProductName=Ujwalam
VersionInfoDescription=Ujwalam installer
VersionInfoProductVersion={#NumVersion}
VersionInfoProductTextVersion={#AppVersion}
DefaultDirName={localappdata}\Programs\Ujwalam
; The folder page always shows, also on an update: prefilled with the folder of the install there now (user
; 2026-12-04, D482: an update must never pick the folder without the user seeing it). Silent runs (/SILENT, /VERYSILENT:
; the studio's "Update available", the Sandbox tests) show no pages and use /DIR= or the previous folder.
UsePreviousAppDir=yes
DisableDirPage=no
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableReadyPage=no
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
; Light or dark like Windows (D483).
WizardStyle=modern dynamic
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\ujwalam.ico
UninstallDisplayName=Ujwalam
CloseApplications=yes
CloseApplicationsFilter=*.exe,*.dll
RestartApplications=no
AllowNoIcons=yes
AppendDefaultDirName=no
DirExistsWarning=no
OutputDir={#OutDir}
OutputBaseFilename={#OutName}
Compression=lzma2/fast
SolidCompression=yes
LZMAUseSeparateProcess=yes
LZMANumBlockThreads=4
SetupLogging=yes
ChangesAssociations=no
ChangesEnvironment=no

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel2=This installs Ujwalam {#AppVersion} on your computer.%n%nYou do not need administrator rights. Your stream keys stay in Windows Credential Manager.%n%nClose Ujwalam before you continue.
SelectDirLabel3=Ujwalam and its data will be kept in this folder.%n%nTo update Ujwalam, keep the folder shown here. For a new install, pick an empty folder or a new one.
FinishedLabel=Ujwalam is installed. You can start it from the Start menu or the desktop shortcut.

[Tasks]
Name: "desktopicon"; Description: "Put a Ujwalam shortcut on the desktop"; GroupDescription: "Shortcuts:"
Name: "startmenu"; Description: "Add Ujwalam and Ujwalam (practice) to the Start menu"; GroupDescription: "Shortcuts:"
Name: "startup"; Description: "Start Ujwalam when Windows starts (going live still needs your Start stream click)"; GroupDescription: "Starting:"; Flags: unchecked

[Files]
; The wizard measures the data of an earlier install with these, from its temporary folder, before anything is
; installed (D483). First in the list: Setup unpacks them without unpacking the program first. The compiler stores
; each file once, so the program's own copies below take no extra space.
Source: "{#Stage}\runtime\node\node.exe"; Flags: dontcopy noencryption
Source: "{#Stage}\tools\package\import-groups.mjs"; Flags: dontcopy noencryption
Source: "{#Stage}\data\install\import-groups.json"; Flags: dontcopy noencryption
Source: "{#Stage}\*"; DestDir: "{app}\program"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\ujwalam-start.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\ujwalam-posting.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\Ujwalam.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\ujwalam.ico"; DestDir: "{app}"; Flags: ignoreversion
; The one-folder marker last, once the program files are in. A normal file of this setup: if it cannot be written,
; Setup reports the error and the install fails (the old program folder is put back), never an install without it
; (review LOW, D481: without it the start program would fall back to the old data folder in %LOCALAPPDATA%).
Source: "{#SourcePath}one-folder-marker.json"; DestDir: "{app}"; DestName: "ujwalam-install.json"; Flags: ignoreversion

[Icons]
; The taskbar id must match taskbarid::kId (app/studio/src/taskbar_id.h; tests/taskbar-id.test.mjs).
Name: "{autoprograms}\Ujwalam"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam (going live still needs a Start stream click)"; AppUserModelID: "Ujwalam.Studio"; Tasks: startmenu
Name: "{autoprograms}\Ujwalam (practice)"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam practice: devices on, no streaming"; AppUserModelID: "Ujwalam.Studio"; Tasks: startmenu
Name: "{autodesktop}\Ujwalam"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam (going live still needs a Start stream click)"; AppUserModelID: "Ujwalam.Studio"; Tasks: desktopicon

[Registry]
; "Start Ujwalam when Windows starts" (D483): this user's Run key, removed by Setup when the box is not ticked
; (CurStepChanged) and by the uninstall only when it starts this copy (CurUninstallStepChanged; no uninsdeletevalue,
; which would also remove it when it starts another copy, review M6). The studio opens; going live still needs the
; Start stream click.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Ujwalam"; ValueData: """{app}\ujwalam-start.exe"" --live --allow-devices"; Check: WantStartup
; D540 M1 "Keep posting when Ujwalam is closed" (Settings > Posting & growth, on by default): the posting monitor starts
; at sign-in. Written on a fresh install and on an update that found it (PostingWanted); an update of a copy whose
; user turned the setting off (the app removed the value) leaves it off. The uninstall removes it when it starts this copy.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "{#PostingRunValue}"; ValueData: """{app}\{#PostingExe}"""; Check: PostingWanted

[Run]
; Started by Setup as this user (Setup never runs elevated: PrivilegesRequired=lowest), after Setup ends (nowait).
; Ujwalam is started only when the after-install step ended well and no data move is half done (review M3: the
; studio would make files where the import still has to put the old ones).
Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; Description: "Start Ujwalam now"; Flags: postinstall nowait skipifsilent; Check: PostOk
Filename: "{win}\notepad.exe"; Parameters: """{app}\install.log"""; Description: "Open the install log"; Flags: postinstall nowait skipifsilent unchecked; Check: InstallLogExists
Filename: "{win}\notepad.exe"; Parameters: """{app}\program\{#ChangelogName}"""; Description: "Show what changed"; Flags: postinstall nowait skipifsilent unchecked; Check: ChangelogExists
; Every entry here is postinstall: entries without it run before CurStepChanged(ssPostInstall) sets PostRc, so a Check
; that reads PostRc would always see -1. Programs that must start after a silent install start from CurStepChanged.

[UninstallDelete]
; The program folder is removed by DeleteTreeNoLinks at the end of the uninstall (links never followed, review LOW 7).
Type: files; Name: "{app}\ujwalam-install.json"
Type: files; Name: "{app}\current.txt"
Type: files; Name: "{app}\previous.txt"
Type: files; Name: "{app}\install.log"
Type: files; Name: "{app}\current.txt.new"
Type: files; Name: "{app}\ujwalam-import.json"
Type: files; Name: "{app}\ujwalam-import.json.new"

[Code]
// InitGroups, GroupIds/Titles/Explain/Unticked/Default, StageBytes, WhatsNew: generated by inno-setup.mjs from
// data/install/import-groups.json, this build's changelog and the staged program.
#include Generated

const
  ProgramDir = 'program';
  AsideDir = '.setup-old-program';
  // Folders moved aside before they are deleted (inno-post.mjs ASIDE_PREFIX, ASIDE_STAMP): the program folder here,
  // the 1.0.2/1.0.3 version folders there. The stamp's time is the time of the move (Settings > Storage ages by it).
  AsidePrefix = '.setup-old-';
  AsideStamp = '.setup-moved-aside.txt';
  Marker = 'ujwalam-install.json';
  Journal = 'ujwalam-import.json';
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  // D540 M1 posting monitor (services/posting/monitor-autostart.mjs RUN_VALUE, TRAY_EXE)
  PostingRunValue = '{#PostingRunValue}';
  PostingExe = '{#PostingExe}';
  UninstKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{5846DED5-EBCD-485F-80F5-D54947A72EB1}_is1';

var
  DeleteData: Boolean;
  AsideMade: Boolean;
  FilesDone: Boolean;
  // Earlier installs page
  InstallsPage: TWizardPage;
  InstallList: TNewCheckListBox;
  ActUpdate, ActFresh, ActRepair: TNewRadioButton;
  ActionNote: TNewStaticText;
  ResumeBox: TNewCheckBox;
  FoundRoots, FoundKinds: array of String;
  FoundCount: Integer;
  PendingRoot: String;
  // 'new' (nothing found), 'update', 'fresh', 'repair'; SourceRoot = the install chosen on the page
  Mode, SourceRoot: String;
  // What to bring over page
  ImportPage: TWizardPage;
  MoveBtn, CopyBtn: TNewRadioButton;
  ModeNote, KeysNote: TNewStaticText;
  GroupList: TNewCheckListBox;
  ScannedFor: String;
  ScanOk: Boolean;
  GroupBytes, GroupFiles: array of Int64;
  OtherNames: String;
  ClosingPage: TOutputMarqueeProgressWizardPage;
  // Scan "pull" lines: ticking PullBy[i] also brings PullBytes[i] of group PullGroup[i] (refs, review HIGH 2)
  PullBy, PullGroup: array of String;
  PullBytes, PullItems: array of Int64;
  PullNote: TNewStaticText;
  // Decided in PrepareToInstall
  ImportWanted, ResumeWanted: Boolean;
  // D540 M1: register and start the posting monitor (a fresh install, or an update that found it registered)
  PostingOn: Boolean;
  // D540 M1 review: this Setup closed a running posting monitor (started again when the install does not finish)
  PostingClosed: Boolean;
  PostingApp: String;
  ImpFrom, ImpMode, ImpGroups: String;
  // The after-install step's exit code (-1 until it ran)
  PostRc: Integer;
  // Uninstall
  UKeep, URemove: TNewRadioButton;
  UList: TNewCheckListBox;
  RemoveIds: String;
  // Uninstall of a copy that is not the one Windows lists (review M6): its key values and shortcuts are put back
  OtherCurrent: Boolean;
  KeyNames, KeyStrs: TArrayOfString;
  KeyDwords: array of Cardinal;
  KeyIsDword: array of Boolean;

function HasParam(const Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then
      Result := True;
end;

// The value of /Name=value on the command line, '' when not given.
function ParamValue(const Name: String): String;
begin
  Result := ExpandConstant('{param:' + Name + '|}');
end;

procedure ExitProcess(uExitCode: Cardinal); external 'ExitProcess@kernel32.dll stdcall';
function GetCurrentProcessId: Integer; external 'GetCurrentProcessId@kernel32.dll stdcall';

// The "Update available" button of 1.0.1 and older runs a newer Ujwalam-Setup-<version>.exe hidden, with the old
// setup's arguments (--update --quiet --next-start --install-root <root>), as a child that dies with the studio. This
// installer must never run that way: it stops at once and changes nothing, with exit code 15, which those versions
// show as "Ujwalam is open, so its start program could not be updated for this version. Close Ujwalam, then run
// <this file> to finish the update. Nothing you use was changed." Run by hand, it then installs normally.
function InitializeSetup: Boolean;
begin
  Result := True;
  PostRc := -1;
  if HasParam('--update') or HasParam('--install-root') then
  begin
    Log('started by an old Ujwalam updater (--update): stopped, nothing changed (exit 15)');
    ExitProcess(15);
  end;
end;

function OldRoot: String;
begin
  Result := ExpandConstant('{localappdata}\Ujwalam');
end;

// The old setup's install (1.0.1 and older): a current.txt and a data folder in %LOCALAPPDATA%\Ujwalam.
function OldInstallFound: Boolean;
begin
  Result := FileExists(OldRoot + '\current.txt') and DirExists(OldRoot + '\data');
end;

function SamePath(const A, B: String): Boolean;
begin
  Result := CompareText(RemoveBackslashUnlessRoot(A), RemoveBackslashUnlessRoot(B)) = 0;
end;

function IsInside(const Child, Parent: String): Boolean;
begin
  Result := Pos(Lowercase(AddBackslash(Parent)), Lowercase(AddBackslash(Child))) = 1;
end;

// "1.2 GB", "340 MB", "12 KB".
function SizeText(const B: Int64): String;
begin
  if B >= 1073741824 then
    Result := IntToStr(B div 1073741824) + '.' + IntToStr((B mod 1073741824) * 10 div 1073741824) + ' GB'
  else if B >= 1048576 then
    Result := IntToStr(B div 1048576) + ' MB'
  else
    Result := IntToStr((B + 1023) div 1024) + ' KB';
end;

// Bytes in Dir and below; links and junctions are not followed.
function DirBytes(const Dir: String): Int64;
var
  F: TFindRec;
begin
  Result := 0;
  if FindFirst(AddBackslash(Dir) + '*', F) then
  begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') and ((F.Attributes and $400) = 0) then
        begin
          if (F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
            Result := Result + DirBytes(AddBackslash(Dir) + F.Name)
          else
            Result := Result + Int64(F.SizeHigh) * 65536 * 65536 + F.SizeLow;
        end;
      until not FindNext(F);
    finally
      FindClose(F);
    end;
  end;
end;

// The string value of "Key" in a small JSON text ('' when not found); \\ and \" are unescaped.
function JsonStr(const Text, Key: String): String;
var
  P: Integer;
  S: String;
begin
  Result := '';
  P := Pos('"' + Key + '"', Text);
  if P = 0 then
    Exit;
  S := Copy(Text, P + Length(Key) + 2, Length(Text));
  P := Pos('"', S);
  if (P = 0) or (Pos(':', Copy(S, 1, P)) = 0) then
    Exit;
  S := Copy(S, P + 1, Length(S));
  P := 1;
  while (P <= Length(S)) and (S[P] <> '"') do
  begin
    if (S[P] = '\') and (P < Length(S)) then
      Delete(S, P, 1);
    P := P + 1;
  end;
  Result := Copy(S, 1, P - 1);
end;

function FileText(const F: String): String;
var
  A: AnsiString;
begin
  Result := '';
  if LoadStringFromFile(F, A) then
    Result := String(A);
end;

// The version of the Ujwalam in Root: program\release.json (1.0.4 on), else current.txt (1.0.1 to 1.0.3).
function ReadVersion(const Root: String): String;
begin
  Result := JsonStr(FileText(Root + '\' + ProgramDir + '\release.json'), 'version');
  if Result = '' then
    Result := Trim(FileText(Root + '\current.txt'));
  if Result = '' then
    Result := 'unknown';
end;

// True when Dir is empty, or holds only what an uninstall that kept the settings left: a Ujwalam data folder (with
// core\ or ujwalam.json in it) and install.log. The uninstall promises that a new install into that folder uses them.
function FolderIsEmptyOrKeptData(const Dir: String): Boolean;
var
  F: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Dir) + '*', F) then
  begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') then
        begin
          if CompareText(F.Name, 'data') = 0 then
            Result := DirExists(AddBackslash(Dir) + 'data\core') or FileExists(AddBackslash(Dir) + 'data\ujwalam.json')
          else if CompareText(F.Name, 'install.log') <> 0 then
            Result := False;
        end;
      until (not Result) or (not FindNext(F));
    finally
      FindClose(F);
    end;
  end;
end;

// A Ujwalam install root of either layout: the one-folder marker (1.0.4 on) or current.txt (1.0.2, 1.0.3, the old setup).
function HoldsUjwalam(const Dir: String): Boolean;
begin
  Result := FileExists(AddBackslash(Dir) + Marker) or FileExists(AddBackslash(Dir) + 'current.txt');
end;

// True when Dir is an install made by this installer: its uninstaller is there, or the uninstall key of this AppId
// points at it.
function OurInstallAt(const Dir: String): Boolean;
var
  Loc: String;
begin
  Result := FileExists(AddBackslash(Dir) + 'unins000.exe');
  if (not Result) and RegQueryStringValue(HKCU, UninstKey, 'InstallLocation', Loc) then
    Result := (Loc <> '') and SamePath(Loc, Dir);
end;

// Deletes the folder Dir and what is in it, but never follows a link: a junction or symbolic link inside is removed
// as a link (its target, which may be outside the folder, is not touched; review LOW 7).
procedure DeleteTreeNoLinks(const Dir: String);
var
  F: TFindRec;
  P: String;
begin
  // Dir itself a link: remove the link only.
  if FindFirst(RemoveBackslashUnlessRoot(Dir), F) then
  begin
    try
      if (F.Attributes and $400) <> 0 then
      begin
        RemoveDir(Dir);
        Exit;
      end;
    finally
      FindClose(F);
    end;
  end;
  if FindFirst(AddBackslash(Dir) + '*', F) then
  begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') then
        begin
          P := AddBackslash(Dir) + F.Name;
          if (F.Attributes and $400) <> 0 then // FILE_ATTRIBUTE_REPARSE_POINT: the link only
          begin
            if (F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
              RemoveDir(P)
            else
              DeleteFile(P);
          end
          else if (F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0 then
            DeleteTreeNoLinks(P)
          else
            DeleteFile(P);
        end;
      until not FindNext(F);
    finally
      FindClose(F);
    end;
  end;
  RemoveDir(Dir);
end;

// Why this folder cannot be used, or '' when it can: never the old setup's folder %LOCALAPPDATA%\Ujwalam or anything
// inside it, whatever it holds (Setup does not install there); never another Ujwalam install (a marker or current.txt)
// that this installer did not make; never a folder that already holds other files (its data folder would be mixed
// with Ujwalam's, and an uninstall that deletes settings would take it), except the settings an uninstall kept there.
function FolderProblem(const Dir: String): String;
begin
  Result := '';
  if SamePath(Dir, OldRoot) or IsInside(Dir, OldRoot) then
    Result := 'This is the folder of the old Ujwalam setup, which this Setup does not install into. Please pick another folder, for example ' + ExpandConstant('{localappdata}\Programs\Ujwalam') + '.'
  else if DirExists(Dir) and HoldsUjwalam(Dir) and (not OurInstallAt(Dir)) then
    Result := 'This folder holds a Ujwalam that was not installed by this Setup. Please pick an empty folder or a new one (Setup makes it for you).'
  else if DirExists(Dir) and (not HoldsUjwalam(Dir)) and (not FolderIsEmptyOrKeptData(Dir)) then
    Result := 'This folder already has other files in it. Please pick an empty folder or a new one (Setup makes it for you).';
end;

// ---- measuring the data of an install (tools/package/import-groups.mjs scan) ----

// Splits a tab-separated line; field N counted from 1.
function Field(const S: String; N: Integer): String;
var
  T: String;
  P: Integer;
begin
  T := S;
  while N > 1 do
  begin
    P := Pos(#9, T);
    if P = 0 then
    begin
      T := '';
      Break;
    end;
    T := Copy(T, P + 1, Length(T));
    N := N - 1;
  end;
  P := Pos(#9, T);
  if P > 0 then
    T := Copy(T, 1, P - 1);
  Result := T;
end;

function GroupIndex(const Id: String): Integer;
var
  I: Integer;
begin
  Result := -1;
  for I := 0 to GetArrayLength(GroupIds) - 1 do
    if GroupIds[I] = Id then
      Result := I;
end;

// Measures each group of DataDir with Node.js (Node, Script, GroupsFile). Fills GroupBytes, GroupFiles, OtherNames.
function RunScan(const Node, Script, GroupsFile, DataDir: String): Boolean;
var
  OutFile: String;
  Lines: TArrayOfString;
  I, G, Rc: Integer;
begin
  Result := False;
  SetArrayLength(GroupBytes, GetArrayLength(GroupIds));
  SetArrayLength(GroupFiles, GetArrayLength(GroupIds));
  for I := 0 to GetArrayLength(GroupIds) - 1 do
  begin
    GroupBytes[I] := 0;
    GroupFiles[I] := 0;
  end;
  OtherNames := '';
  SetArrayLength(PullBy, 0);
  SetArrayLength(PullGroup, 0);
  SetArrayLength(PullBytes, 0);
  SetArrayLength(PullItems, 0);
  OutFile := ExpandConstant('{tmp}\scan.txt');
  DeleteFile(OutFile);
  if not Exec(Node, AddQuotes(Script) + ' scan --data ' + AddQuotes(DataDir) + ' --groups-file ' + AddQuotes(GroupsFile) + ' --out ' + AddQuotes(OutFile), ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Rc) or (Rc <> 0) then
  begin
    Log('could not measure ' + DataDir + ' (exit ' + IntToStr(Rc) + ')');
    Exit;
  end;
  if not LoadStringsFromFile(OutFile, Lines) then
    Exit;
  for I := 0 to GetArrayLength(Lines) - 1 do
  begin
    if Field(Lines[I], 1) = 'group' then
    begin
      G := GroupIndex(Field(Lines[I], 2));
      if G >= 0 then
      begin
        GroupBytes[G] := StrToInt64Def(Field(Lines[I], 3), 0);
        GroupFiles[G] := StrToInt64Def(Field(Lines[I], 4), 0);
      end;
    end
    else if Field(Lines[I], 1) = 'other' then
    begin
      if OtherNames <> '' then
        OtherNames := OtherNames + ', ';
      OtherNames := OtherNames + Field(Lines[I], 2);
    end
    else if Field(Lines[I], 1) = 'pull' then
    begin
      G := GetArrayLength(PullBy);
      SetArrayLength(PullBy, G + 1);
      SetArrayLength(PullGroup, G + 1);
      SetArrayLength(PullBytes, G + 1);
      SetArrayLength(PullItems, G + 1);
      PullBy[G] := Field(Lines[I], 2);
      PullGroup[G] := Field(Lines[I], 3);
      PullBytes[G] := StrToInt64Def(Field(Lines[I], 4), 0);
      PullItems[G] := StrToInt64Def(Field(Lines[I], 5), 0);
    end
    else if Field(Lines[I], 1) = 'link' then
      Log(DataDir + ' is a link or junction: nothing in it is measured or brought over');
  end;
  Result := True;
end;

// True when group Id is ticked in the list of the What to bring over page.
function GroupTicked(const Id: String): Boolean;
var
  G: Integer;
begin
  G := GroupIndex(Id);
  Result := (G >= 0) and (G < GroupList.Items.Count) and GroupList.Checked[G];
end;

// Bytes that ticked groups bring from unticked ones (refs; the scan's pull lines). Ticked: comma list of ids, or ''
// for the ticks on the What to bring over page.
function PulledBytes(const Ticked: String): Int64;
var
  I: Integer;
  ByOn, GroupOn: Boolean;
begin
  Result := 0;
  for I := 0 to GetArrayLength(PullBy) - 1 do
  begin
    if Ticked = '' then
    begin
      ByOn := GroupTicked(PullBy[I]);
      GroupOn := GroupTicked(PullGroup[I]);
    end
    else
    begin
      ByOn := Pos(',' + PullBy[I] + ',', ',' + Ticked + ',') > 0;
      GroupOn := Pos(',' + PullGroup[I] + ',', ',' + Ticked + ',') > 0;
    end;
    if ByOn and (not GroupOn) then
      Result := Result + PullBytes[I];
  end;
end;

// ---- earlier installs page ----

function SelectedInstall: Integer;
var
  I: Integer;
begin
  Result := -1;
  for I := 0 to InstallList.Items.Count - 1 do
    if InstallList.Checked[I] then
      Result := I;
end;

procedure UpdateActionNote;
begin
  if ActUpdate.Checked then
    ActionNote.Caption := 'Puts Ujwalam {#AppVersion} into the same folder. Your data stays where it is.'
  else if ActRepair.Checked then
    ActionNote.Caption := 'Puts the program files back as they should be. Your data is not touched.'
  else
    ActionNote.Caption := 'You pick a new folder next, then choose what to bring over from this install.';
end;

procedure InstallClick(Sender: TObject);
var
  I: Integer;
  Ours: Boolean;
begin
  I := SelectedInstall;
  Ours := (I >= 0) and (FoundKinds[I] = 'ours');
  ActUpdate.Enabled := Ours;
  ActRepair.Enabled := Ours;
  if not Ours then
    ActFresh.Checked := True
  else if not (ActUpdate.Checked or ActRepair.Checked or ActFresh.Checked) then
    ActUpdate.Checked := True;
  UpdateActionNote;
end;

procedure ActionClick(Sender: TObject);
begin
  UpdateActionNote;
end;

// Adds an install to the list (once per folder). Kind: 'ours' (this installer's install: update, repair or fresh
// copy), 'old' (the old setup's folder) or 'other' (a folder with Ujwalam data the user added): fresh copy only.
procedure AddFound(const Root, Kind: String);
var
  I: Integer;
  Sub: String;
begin
  for I := 0 to FoundCount - 1 do
    if SamePath(FoundRoots[I], Root) then
      Exit;
  SetArrayLength(FoundRoots, FoundCount + 1);
  SetArrayLength(FoundKinds, FoundCount + 1);
  FoundRoots[FoundCount] := Root;
  FoundKinds[FoundCount] := Kind;
  // A silent run shows no page: the data is not measured (a studio update must not wait for it).
  if WizardSilent then
    Sub := 'version ' + ReadVersion(Root)
  else
    Sub := 'version ' + ReadVersion(Root) + ', data ' + SizeText(DirBytes(Root + '\data'));
  if Kind = 'old' then
    Sub := 'old setup, ' + Sub;
  Log('earlier install found: ' + Root + ' (' + Kind + ', ' + Sub + ')');
  InstallList.AddRadioButton(Root, Sub, 0, False, True, nil);
  InstallList.CheckItem(FoundCount, coCheck);
  FoundCount := FoundCount + 1;
  InstallClick(nil);
end;

procedure BrowseClick(Sender: TObject);
var
  D: String;
begin
  D := '';
  if not BrowseForFolder('Pick the folder of an earlier Ujwalam (the folder that has its "data" folder in it).', D, False) then
    Exit;
  D := RemoveBackslashUnlessRoot(D);
  // The data folder itself was picked: use the folder it is in.
  if (CompareText(ExtractFileName(D), 'data') = 0) and (DirExists(D + '\core') or DirExists(D + '\host')) then
    D := ExtractFileDir(D);
  if not (HoldsUjwalam(D) or DirExists(D + '\data\core') or FileExists(D + '\data\ujwalam.json')) then
  begin
    MsgBox('No Ujwalam data was found in this folder.' + #13#10#13#10 + 'Pick the folder that has the "data" folder of your earlier Ujwalam in it.', mbInformation, MB_OK);
    Exit;
  end;
  if SamePath(D, OldRoot) then
    AddFound(D, 'old')
  else if HoldsUjwalam(D) and OurInstallAt(D) then
    AddFound(D, 'ours')
  else
    AddFound(D, 'other');
end;

procedure CreateInstallsPage;
var
  Intro: TNewStaticText;
  Browse: TNewButton;
  S: Integer;
begin
  InstallsPage := CreateCustomPage(wpWelcome, 'Ujwalam is already on this computer', 'Choose the install and what Setup should do with it.');
  S := InstallsPage.SurfaceHeight;
  Intro := TNewStaticText.Create(InstallsPage);
  Intro.Parent := InstallsPage.Surface;
  Intro.AutoSize := False;
  Intro.WordWrap := True;
  Intro.Width := InstallsPage.SurfaceWidth;
  Intro.Height := ScaleY(28);
  Intro.Caption := 'Setup found these installs. Pick one. Not listed? Click "Add a folder..." to find it.';
  InstallList := TNewCheckListBox.Create(InstallsPage);
  InstallList.Parent := InstallsPage.Surface;
  InstallList.Top := ScaleY(30);
  InstallList.Width := InstallsPage.SurfaceWidth;
  InstallList.Height := S - ScaleY(170);
  InstallList.Flat := True;
  InstallList.OnClickCheck := @InstallClick;
  Browse := TNewButton.Create(InstallsPage);
  Browse.Parent := InstallsPage.Surface;
  Browse.Caption := 'Add a folder...';
  Browse.Top := S - ScaleY(136);
  Browse.Height := ScaleY(23);
  Browse.Width := ScaleX(120);
  Browse.OnClick := @BrowseClick;
  ActUpdate := TNewRadioButton.Create(InstallsPage);
  ActUpdate.Parent := InstallsPage.Surface;
  ActUpdate.Caption := 'Update this install';
  ActUpdate.Top := S - ScaleY(108);
  ActUpdate.Width := InstallsPage.SurfaceWidth;
  ActUpdate.OnClick := @ActionClick;
  ActFresh := TNewRadioButton.Create(InstallsPage);
  ActFresh.Parent := InstallsPage.Surface;
  ActFresh.Caption := 'Install a fresh copy in another folder';
  ActFresh.Top := S - ScaleY(88);
  ActFresh.Width := InstallsPage.SurfaceWidth;
  ActFresh.OnClick := @ActionClick;
  ActRepair := TNewRadioButton.Create(InstallsPage);
  ActRepair.Parent := InstallsPage.Surface;
  ActRepair.Caption := 'Repair this install';
  ActRepair.Top := S - ScaleY(68);
  ActRepair.Width := InstallsPage.SurfaceWidth;
  ActRepair.OnClick := @ActionClick;
  ActionNote := TNewStaticText.Create(InstallsPage);
  ActionNote.Parent := InstallsPage.Surface;
  ActionNote.AutoSize := False;
  ActionNote.WordWrap := True;
  ActionNote.Top := S - ScaleY(46);
  ActionNote.Width := InstallsPage.SurfaceWidth;
  ActionNote.Height := ScaleY(28);
  ResumeBox := TNewCheckBox.Create(InstallsPage);
  ResumeBox.Parent := InstallsPage.Surface;
  ResumeBox.Top := S - ScaleY(17);
  ResumeBox.Width := InstallsPage.SurfaceWidth;
  ResumeBox.Height := ScaleY(17);
  ResumeBox.Checked := True;
  ResumeBox.Visible := False;
  FoundCount := 0;
  Mode := 'new';
  SourceRoot := '';
  PendingRoot := '';
end;

// The installs Setup can find by itself: the one this AppId points at, and the old setup's folder.
procedure FindInstalls;
var
  Loc: String;
begin
  Loc := WizardForm.PrevAppDir;
  if (Loc = '') and RegQueryStringValue(HKCU, UninstKey, 'InstallLocation', Loc) then
    Loc := RemoveBackslashUnlessRoot(Loc);
  if (Loc <> '') and DirExists(Loc) and HoldsUjwalam(Loc) then
  begin
    AddFound(RemoveBackslashUnlessRoot(Loc), 'ours');
    if FileExists(AddBackslash(Loc) + Journal) then
      PendingRoot := RemoveBackslashUnlessRoot(Loc);
  end;
  if OldInstallFound then
    AddFound(OldRoot, 'old');
  if FoundCount > 0 then
    InstallList.CheckItem(0, coCheck);
  InstallClick(nil);
  if PendingRoot <> '' then
  begin
    ResumeBox.Caption := 'Finish bringing the data over (an earlier Setup stopped half way)';
    ResumeBox.Visible := True;
  end;
end;

// ---- what to bring over page ----

function TickedBytes: Int64;
var
  I: Integer;
begin
  Result := 0;
  for I := 0 to GroupList.Items.Count - 1 do
    if GroupList.Checked[I] and (I < GetArrayLength(GroupBytes)) then
      Result := Result + GroupBytes[I];
  Result := Result + PulledBytes('');
end;

// Review HIGH 2: a ticked group whose list (refs) uses files in an unticked group brings those too; said in plain
// words under the list.
procedure UpdatePullNote;
var
  I, G, B: Integer;
  T: String;
begin
  T := '';
  for I := 0 to GetArrayLength(PullBy) - 1 do
    if GroupTicked(PullBy[I]) and (not GroupTicked(PullGroup[I])) then
    begin
      G := GroupIndex(PullGroup[I]);
      B := GroupIndex(PullBy[I]);
      if (G >= 0) and (B >= 0) then
      begin
        if T <> '' then
          T := T + ' ';
        T := T + 'Note: "' + GroupTitles[B] + '" also brings ' + IntToStr(PullItems[I]) + ' of the "' + GroupTitles[G] + '" (' + SizeText(PullBytes[I]) + '), because your queued posts use files in them.';
      end;
    end;
  PullNote.Caption := T;
end;

function OtherDrive: Boolean;
begin
  Result := CompareText(ExtractFileDrive(SourceRoot), ExtractFileDrive(WizardDirValue)) <> 0;
end;

procedure UpdateModeTexts;
var
  T: String;
begin
  CopyBtn.Caption := 'Copy (needs ' + SizeText(TickedBytes) + ' free)';
  T := 'Move: the old folder no longer has these files. Copy: the old folder stays as it is.';
  if OtherDrive then
    T := T + ' The new folder is on another drive, so a move copies first and also needs ' + SizeText(TickedBytes) + ' free.';
  ModeNote.Caption := T;
  UpdatePullNote;
end;

procedure GroupClick(Sender: TObject);
begin
  UpdateModeTexts;
end;

procedure CreateImportPage;
var
  S: Integer;
begin
  ImportPage := CreateCustomPage(wpSelectDir, 'What to bring over', 'Choose what Setup brings from the earlier install into the new folder.');
  S := ImportPage.SurfaceHeight;
  MoveBtn := TNewRadioButton.Create(ImportPage);
  MoveBtn.Parent := ImportPage.Surface;
  MoveBtn.Caption := 'Move (fast, needs no extra space)';
  MoveBtn.Width := ImportPage.SurfaceWidth;
  MoveBtn.Checked := True;
  MoveBtn.OnClick := @GroupClick;
  CopyBtn := TNewRadioButton.Create(ImportPage);
  CopyBtn.Parent := ImportPage.Surface;
  CopyBtn.Top := ScaleY(20);
  CopyBtn.Width := ImportPage.SurfaceWidth;
  CopyBtn.OnClick := @GroupClick;
  ModeNote := TNewStaticText.Create(ImportPage);
  ModeNote.Parent := ImportPage.Surface;
  ModeNote.AutoSize := False;
  ModeNote.WordWrap := True;
  ModeNote.Top := ScaleY(40);
  ModeNote.Width := ImportPage.SurfaceWidth;
  ModeNote.Height := ScaleY(30);
  GroupList := TNewCheckListBox.Create(ImportPage);
  GroupList.Parent := ImportPage.Surface;
  GroupList.Top := ScaleY(72);
  GroupList.Width := ImportPage.SurfaceWidth;
  GroupList.Height := S - ScaleY(72 + 32 + 30);
  GroupList.Flat := True;
  GroupList.OnClickCheck := @GroupClick;
  PullNote := TNewStaticText.Create(ImportPage);
  PullNote.Parent := ImportPage.Surface;
  PullNote.AutoSize := False;
  PullNote.WordWrap := True;
  PullNote.Top := S - ScaleY(28 + 30);
  PullNote.Width := ImportPage.SurfaceWidth;
  PullNote.Height := ScaleY(28);
  PullNote.Font.Style := [fsBold];
  KeysNote := TNewStaticText.Create(ImportPage);
  KeysNote.Parent := ImportPage.Surface;
  KeysNote.AutoSize := False;
  KeysNote.WordWrap := True;
  KeysNote.Top := S - ScaleY(28);
  KeysNote.Width := ImportPage.SurfaceWidth;
  KeysNote.Height := ScaleY(28);
  KeysNote.Caption := 'Your stream keys are kept in Windows Credential Manager. Setup does not touch them, so they keep working.';
end;

// Fills a group list: one tick box per group, its size, what it is and what leaving it out means.
procedure FillGroups(List: TNewCheckListBox; Measured, ForImport: Boolean);
var
  I: Integer;
  Cap, Sub: String;
  Has: Boolean;
begin
  List.Items.Clear;
  for I := 0 to GetArrayLength(GroupIds) - 1 do
  begin
    Cap := GroupTitles[I] + #13#10 + GroupExplain[I];
    if ForImport then
      Cap := Cap + ' ' + GroupUnticked[I];
    if (GroupIds[I] = 'other') and (OtherNames <> '') then
      Cap := Cap + ' Found: ' + OtherNames + '.';
    Has := (not Measured) or (GroupFiles[I] > 0);
    if not Measured then
      Sub := 'size not measured'
    else if Has then
      Sub := SizeText(GroupBytes[I])
    else
      Sub := 'empty';
    List.AddCheckBox(Cap, Sub, 0, ForImport and GroupDefault[I] and Has, Has, False, True, nil);
  end;
end;

// Measures the install the data comes from (once per install; Next on the folder page, under a progress bar).
procedure MeasureSource;
begin
  if ScannedFor <> SourceRoot then
  begin
    ClosingPage.SetText('Measuring the data of the earlier install...', SourceRoot);
    ClosingPage.Show;
    try
      ClosingPage.Animate;
      ScanOk := False;
      try
        ExtractTemporaryFile('node.exe');
        ExtractTemporaryFile('import-groups.mjs');
        ExtractTemporaryFile('import-groups.json');
        ScanOk := RunScan(ExpandConstant('{tmp}\node.exe'), ExpandConstant('{tmp}\import-groups.mjs'), ExpandConstant('{tmp}\import-groups.json'), SourceRoot + '\data');
      except
        Log('measuring failed: ' + GetExceptionMessage);
      end;
    finally
      ClosingPage.Hide;
    end;
    ScannedFor := SourceRoot;
    FillGroups(GroupList, ScanOk, True);
  end;
end;

// ---- wizard ----

procedure InitializeWizard;
begin
  InitGroups;
  WizardForm.WelcomeLabel2.Caption := 'This installs Ujwalam {#AppVersion} on your computer.' + #13#10#13#10
    + 'What is new:' + #13#10 + WhatsNew + #13#10#13#10
    + 'Space needed: about ' + SizeText(StageBytes) + '. You do not need administrator rights. Your stream keys stay in Windows Credential Manager.';
  CreateInstallsPage;
  CreateImportPage;
  ClosingPage := CreateOutputMarqueeProgressPage('Please wait', '');
  FindInstalls;
end;

function ImportShown: Boolean;
begin
  Result := (Mode = 'fresh') and (SourceRoot <> '') and DirExists(SourceRoot + '\data') and (not DirExists(AddBackslash(WizardDirValue) + 'data'));
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  // Review HIGH 1: a silent run never uses the earlier installs page (Inno still calls these functions then): /DIR=
  // wins, and the install it names is the one updated (the studio's update passes its own folder).
  if PageID = InstallsPage.ID then
    Result := WizardSilent or ((FoundCount = 0) and (PendingRoot = ''))
  else if PageID = ImportPage.ID then
    Result := not ImportShown;
end;

procedure CurPageChanged(CurPageID: Integer);
begin
  if CurPageID = ImportPage.ID then
    UpdateModeTexts;
end;

// The folder offered for a fresh copy: the usual one, unless that is the install the data comes from.
function FreshFolder: String;
begin
  Result := ExpandConstant('{localappdata}\Programs\Ujwalam');
  if SamePath(Result, SourceRoot) or IsInside(Result, SourceRoot) or IsInside(SourceRoot, Result) then
    Result := ExpandConstant('{localappdata}\Programs\Ujwalam (new)');
end;

// Space Setup needs on the install drive: the program (an update keeps the old copy aside until the new one is in),
// plus what is copied (a copy, or a move to another drive).
function NeededBytes: Int64;
begin
  Result := StageBytes;
  if ImportShown and (CopyBtn.Checked or OtherDrive) then
    Result := Result + TickedBytes;
end;

function FreeBytes(const Dir: String; var Free: Int64): Boolean;
var
  Total: Int64;
  D: String;
begin
  D := ExtractFileDrive(Dir);
  Result := (D <> '') and GetSpaceOnDisk64(AddBackslash(D), Free, Total);
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  P: String;
  I: Integer;
  Free: Int64;
begin
  Result := True;
  if (CurPageID = InstallsPage.ID) and (not WizardSilent) then
  begin
    I := SelectedInstall;
    if I < 0 then
      Mode := 'new'
    else
    begin
      SourceRoot := FoundRoots[I];
      if ActUpdate.Checked and ActUpdate.Enabled then
        Mode := 'update'
      else if ActRepair.Checked and ActRepair.Enabled then
        Mode := 'repair'
      else
        Mode := 'fresh';
      if Mode = 'fresh' then
      begin
        if SamePath(WizardDirValue, SourceRoot) or IsInside(WizardDirValue, SourceRoot) or IsInside(SourceRoot, WizardDirValue) then
          WizardForm.DirEdit.Text := FreshFolder;
      end
      else
        WizardForm.DirEdit.Text := SourceRoot;
    end;
  end
  else if CurPageID = wpSelectDir then
  begin
    P := FolderProblem(WizardDirValue);
    if (P = '') and (Mode = 'fresh') and (SamePath(WizardDirValue, SourceRoot) or IsInside(WizardDirValue, SourceRoot) or IsInside(SourceRoot, WizardDirValue)) then
      P := 'For a fresh copy, pick a folder outside the install you bring data from (' + SourceRoot + ').';
    if P <> '' then
    begin
      MsgBox(P, mbError, MB_OK);
      Result := False;
    end
    else if ((Mode = 'update') or (Mode = 'repair')) and (not SamePath(WizardDirValue, SourceRoot)) then
      Mode := 'fresh'; // another folder was picked: a fresh copy there, with the choice of what to bring over
    if Result and ImportShown then
      MeasureSource;
  end
  else if CurPageID = wpReady then
  begin
    if FreeBytes(WizardDirValue, Free) and (NeededBytes > Free) then
    begin
      MsgBox('There is not enough free space on ' + ExtractFileDrive(WizardDirValue) + '.' + #13#10#13#10 + 'Setup needs ' + SizeText(NeededBytes) + ' and ' + SizeText(Free) + ' is free.' + #13#10 + 'Free some space, pick Move instead of Copy, or untick some items, then try again.', mbError, MB_OK);
      Result := False;
    end;
  end;
end;

function TickedIds: String;
var
  I: Integer;
begin
  Result := '';
  for I := 0 to GroupList.Items.Count - 1 do
    if GroupList.Checked[I] then
    begin
      if Result <> '' then
        Result := Result + ',';
      Result := Result + GroupIds[I];
    end;
end;

function UpdateReadyMemo(const Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo, MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
var
  I: Integer;
  Free: Int64;
  S: String;
begin
  if Mode = 'update' then
    S := 'Update Ujwalam in its folder to version {#AppVersion}. Your data stays where it is.'
  else if Mode = 'repair' then
    S := 'Repair Ujwalam: put its program files back. Your data is not touched.'
  else if Mode = 'fresh' then
    S := 'Install a fresh copy of Ujwalam {#AppVersion}.'
  else
    S := 'Install Ujwalam {#AppVersion}.';
  S := S + NewLine + NewLine + MemoDirInfo + NewLine + NewLine;
  if ImportShown then
  begin
    if TickedIds = '' then
      S := S + 'Bring over from ' + SourceRoot + ': nothing (you ticked no group).' + NewLine
    else
    begin
      if MoveBtn.Checked then
        S := S + 'Move from ' + SourceRoot + ':' + NewLine
      else
        S := S + 'Copy from ' + SourceRoot + ' (the old folder stays as it is):' + NewLine;
      for I := 0 to GroupList.Items.Count - 1 do
        if GroupList.Checked[I] then
          S := S + Space + GroupTitles[I] + ' (' + GroupList.ItemSubItem[I] + ')' + NewLine;
    end;
    S := S + NewLine;
  end
  else if (Mode = 'fresh') and DirExists(AddBackslash(WizardDirValue) + 'data') then
    S := S + 'The new folder has Ujwalam data already: it is used as it is, and nothing is brought over.' + NewLine + NewLine;
  if (PendingRoot <> '') and ResumeBox.Checked then
    S := S + 'Finish bringing the data over that an earlier Setup started.' + NewLine + NewLine;
  if MemoTasksInfo <> '' then
    S := S + MemoTasksInfo + NewLine + NewLine;
  S := S + 'Space needed on ' + ExtractFileDrive(WizardDirValue) + ': ' + SizeText(NeededBytes);
  if FreeBytes(WizardDirValue, Free) then
    S := S + ' (' + SizeText(Free) + ' free)';
  Result := S + '.';
end;

// Process ids (space separated) of programs running from inside Root, by path; '?' when the list cannot be read.
// Never this Setup itself or a process it was started from (its parent chain): a Setup inside Root, or the studio
// server that started the update, must not be closed under Setup's feet (review M1). A parent counts only when it
// started before its child (a process id can be reused).
function ProcessesMatching(const Root, Only: String): String;
var
  Locator, Svc, Items, Item: Variant;
  I, J, N, Pid, Cur, Steps: Integer;
  Exe, R, Skip: String;
  Pids, Parents: array of Integer;
  Paths, Started: array of String;
begin
  Result := '';
  R := Lowercase(AddBackslash(Root));
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Svc := Locator.ConnectServer('.', 'root\CIMV2');
    Items := Svc.ExecQuery('SELECT ProcessId, ParentProcessId, ExecutablePath, CreationDate FROM Win32_Process');
    N := Items.Count;
    SetArrayLength(Pids, N);
    SetArrayLength(Parents, N);
    SetArrayLength(Paths, N);
    SetArrayLength(Started, N);
    for I := 0 to N - 1 do
    begin
      Item := Items.ItemIndex(I);
      Pids[I] := Item.ProcessId;
      Parents[I] := Item.ParentProcessId;
      Paths[I] := '';
      Started[I] := '';
      if not VarIsNull(Item.ExecutablePath) then
      begin
        Exe := Item.ExecutablePath;
        Paths[I] := Lowercase(Exe);
      end;
      if not VarIsNull(Item.CreationDate) then
      begin
        Exe := Item.CreationDate;
        Started[I] := Exe;
      end;
    end;
    // This Setup and its parent chain.
    Cur := GetCurrentProcessId;
    Skip := ' ' + IntToStr(Cur) + ' ';
    Steps := 0;
    while Steps < 16 do
    begin
      Steps := Steps + 1;
      I := 0;
      while (I < N) and (Pids[I] <> Cur) do
        I := I + 1;
      if (I >= N) or (Parents[I] = 0) or (Pos(' ' + IntToStr(Parents[I]) + ' ', Skip) > 0) then
        Break;
      Pid := Parents[I];
      J := 0;
      while (J < N) and (Pids[J] <> Pid) do
        J := J + 1;
      // Gone, or a newer process that got the parent's id: the chain ends here.
      if (J >= N) or (Started[J] = '') or (Started[I] = '') or (CompareStr(Started[J], Started[I]) > 0) then
        Break;
      Skip := Skip + IntToStr(Pid) + ' ';
      Cur := Pid;
    end;
    for I := 0 to N - 1 do
      if (Paths[I] <> '') and (Pos(R, Paths[I]) = 1) and (Pos(' ' + IntToStr(Pids[I]) + ' ', Skip) = 0)
        and ((Only = '') or (Paths[I] = R + Lowercase(Only))) then
        Result := Result + IntToStr(Pids[I]) + ' ';
  except
    Result := '?';
  end;
end;

function ProcessesUnder(const Root: String): String;
begin
  Result := ProcessesMatching(Root, '');
end;

// D540 M1: the ids of Root\Name processes ('' also when the list cannot be read: the caller's EnsureClosed reports that).
function ProcessesNamed(const Root, Name: String): String;
begin
  Result := ProcessesMatching(Root, Name);
  if Result = '?' then
    Result := '';
end;

// Ends every program running from Root: a polite close first (like clicking the window's X), then, after 30 s, a
// forced stop of each listed process by its own id (no /T: a tree kill could reach this Setup when it was started by
// one of them, review M1). True when none is left; False also when the process list cannot be read any more.
function CloseUnder(const Root: String): Boolean;
var
  Pids, Pid: String;
  I, Rc: Integer;
begin
  Pids := ProcessesUnder(Root);
  for I := 1 to 2 do
  begin
    while (Pids <> '') and (Pids <> '?') do
    begin
      Pid := Copy(Pids, 1, Pos(' ', Pids) - 1);
      Delete(Pids, 1, Pos(' ', Pids));
      if I = 1 then
        Exec(ExpandConstant('{sys}\taskkill.exe'), '/PID ' + Pid, '', SW_HIDE, ewWaitUntilTerminated, Rc)
      else
        Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /PID ' + Pid, '', SW_HIDE, ewWaitUntilTerminated, Rc);
    end;
    Rc := 0;
    repeat
      Sleep(1000);
      Rc := Rc + 1;
      Pids := ProcessesUnder(Root);
    until (Pids = '') or (Pids = '?') or (Rc >= 30);
    if (Pids = '') or (Pids = '?') then
      Break;
  end;
  Result := (Pids = '');
end;

// Ujwalam open in Root: close it (silent with /CLOSEAPPLICATIONS: at once; otherwise after the user's OK). '' when
// it is closed or was not open, else the message that stops Setup. When Windows' process list cannot be read, Setup
// cannot tell and stops (review LOW 2); a folder that does not exist has nothing running from it.
function EnsureClosed(const Root, What: String): String;
var
  Pids: String;
  Closed: Boolean;
begin
  Result := '';
  if not DirExists(Root) then
    Exit;
  Pids := ProcessesUnder(Root);
  if Pids = '' then
    Exit;
  if Pids = '?' then
  begin
    Result := 'Setup cannot tell whether ' + What + ' is open (the Windows list of running programs could not be read). Close it if it is open, restart the PC if this repeats, then run Setup again. Nothing was changed.';
    Exit;
  end;
  if WizardSilent then
  begin
    if not HasParam('/CLOSEAPPLICATIONS') then
    begin
      Result := What + ' is open. Close it and run Setup again.';
      Exit;
    end;
    Closed := CloseUnder(Root);
  end
  else if MsgBox(What + ' is still open.' + #13#10#13#10 + 'Click OK and Setup closes it for you (as if you closed its window). Click Cancel to stop, close it yourself, and run Setup again.', mbConfirmation, MB_OKCANCEL) <> IDOK then
  begin
    Result := 'Setup stopped: close ' + What + ' first, then run Setup again. Nothing was changed.';
    Exit;
  end
  else
  begin
    ClosingPage.SetText('Closing ' + What + '...', 'This can take up to a minute.');
    ClosingPage.Show;
    try
      ClosingPage.Animate;
      Closed := CloseUnder(Root);
    finally
      ClosingPage.Hide;
    end;
  end;
  if not Closed then
    Result := What + ' could not be closed. Close it yourself (or restart the PC), then run Setup again. Nothing was changed.';
end;

// In-place update (D481): the program folder of the install there now is moved aside as a whole (one rename; Windows
// refuses it while a file in the folder is open), so the new files land in an empty folder and nothing of the older
// version is left behind. The copy aside is deleted once the new files are in (CurStepChanged) and put back when the
// install fails or is cancelled (DeinitializeSetup). A copy aside left by a Setup that was stopped (power loss) is the
// last good one when the program folder has no release.json. '' when done, else the message that stops Setup.
function SetProgramAside(const App: String): String;
var
  Prog, Aside: String;
  I: Integer;
begin
  Result := '';
  Prog := App + '\' + ProgramDir;
  Aside := App + '\' + AsideDir;
  if DirExists(Aside) then
  begin
    if DirExists(Prog) and FileExists(Prog + '\release.json') then
    begin
      Log('an old copy of the program folder was left by an earlier Setup: deleted');
      DeleteTreeNoLinks(Aside);
    end
    else
    begin
      Log('the program folder is incomplete and an earlier Setup left a copy aside: that copy is kept to go back to');
      if DirExists(Prog) then
        DeleteTreeNoLinks(Prog);
      AsideMade := True;
      Exit;
    end;
  end;
  if not DirExists(Prog) then
    Exit;
  // Up to a minute: the studio's server, which started a studio update, ends a few seconds after the studio closes.
  for I := 1 to 60 do
  begin
    if RenameFile(Prog, Aside) then
    begin
      AsideMade := True;
      Log('program folder moved aside: ' + Aside);
      if not SaveStringToFile(Aside + '\' + AsideStamp, GetDateTimeString('yyyy-mm-dd hh:nn:ss', '-', ':') + #13#10, False) then
        Log('could not write ' + AsideStamp + ' into ' + Aside);
      Exit;
    end;
    Sleep(1000);
  end;
  Result := 'Setup cannot replace the program files in ' + Prog + ': a file in it is still in use. Close Ujwalam (or restart the PC), then run Setup again. Nothing was changed.';
end;

// The groups ticked by default (data/install/import-groups.json "default").
function DefaultIds: String;
var
  I: Integer;
begin
  Result := '';
  for I := 0 to GetArrayLength(GroupIds) - 1 do
    if GroupDefault[I] then
    begin
      if Result <> '' then
        Result := Result + ',';
      Result := Result + GroupIds[I];
    end;
end;

// What the after-install step brings over (D483). Wizard: the choices on its pages. Silent: only what the command
// line asks for; a first install next to the old setup's folder copies its default groups as 1.0.4 did.
procedure DecideImport(const App: String);
begin
  ImportWanted := False;
  ImpFrom := '';
  ImpMode := '';
  ImpGroups := '';
  if WizardSilent then
  begin
    ImpFrom := ParamValue('IMPORTFROM');
    ImpMode := Lowercase(ParamValue('IMPORT'));
    ImpGroups := ParamValue('GROUPS');
    if HasParam('/NOCOPY') then
      ImpMode := 'none';
    if (ImpFrom = '') and (ImpMode = '') and OldInstallFound then
      ImpFrom := OldRoot;
    if (ImpMode <> 'move') and (ImpMode <> 'none') then
      ImpMode := 'copy';
    if ImpGroups = '' then
      ImpGroups := DefaultIds;
    ImpFrom := RemoveBackslashUnlessRoot(ImpFrom);
    ImportWanted := (ImpMode <> 'none') and (ImpFrom <> '') and DirExists(ImpFrom + '\data') and (not DirExists(App + '\data'));
  end
  else if ImportShown and (TickedIds <> '') then
  begin
    ImpFrom := SourceRoot;
    ImpGroups := TickedIds;
    if MoveBtn.Checked then
      ImpMode := 'move'
    else
      ImpMode := 'copy';
    ImportWanted := True;
  end;
  // A half-done move is finished only when asked: the tick box, or /RESUME in a silent run (review LOW b: the
  // studio's silent update with /NOCOPY must not move data).
  if WizardSilent then
    ResumeWanted := FileExists(App + '\' + Journal) and HasParam('/RESUME')
  else
    ResumeWanted := FileExists(App + '\' + Journal) and ((PendingRoot = '') or ResumeBox.Checked);
  if FileExists(App + '\' + Journal) and (not ResumeWanted) then
    Log('a data move an earlier Setup started is not finished and is left as it is (run Setup again to finish it)');
  if ImportWanted then
    Log('bring data over from ' + ImpFrom + ' (' + ImpMode + '): ' + ImpGroups);
end;

// Review LOW a: a silent import gets the space check the wizard's Ready page makes. '' when there is room (or it
// cannot be measured: the import itself never loses an item when a copy fails for lack of space).
function SilentSpaceProblem(const App: String): String;
var
  I: Integer;
  Need, Free: Int64;
begin
  Result := '';
  if ImpGroups = '' then
    Exit;
  if (ImpMode <> 'copy') and (CompareText(ExtractFileDrive(ImpFrom), ExtractFileDrive(App)) = 0) then
    Exit; // a move on one drive renames: no extra space
  try
    ExtractTemporaryFile('node.exe');
    ExtractTemporaryFile('import-groups.mjs');
    ExtractTemporaryFile('import-groups.json');
    if not RunScan(ExpandConstant('{tmp}\node.exe'), ExpandConstant('{tmp}\import-groups.mjs'), ExpandConstant('{tmp}\import-groups.json'), ImpFrom + '\data') then
    begin
      Log('the space check was skipped: ' + ImpFrom + '\data could not be measured');
      Exit;
    end;
  except
    Log('the space check was skipped: ' + GetExceptionMessage);
    Exit;
  end;
  Need := StageBytes + PulledBytes(ImpGroups);
  for I := 0 to GetArrayLength(GroupIds) - 1 do
    if Pos(',' + GroupIds[I] + ',', ',' + ImpGroups + ',') > 0 then
      Need := Need + GroupBytes[I];
  Log('space needed: ' + SizeText(Need));
  if FreeBytes(App, Free) and (Need > Free) then
    Result := 'There is not enough free space on ' + ExtractFileDrive(App) + ': Setup needs ' + SizeText(Need) + ' and ' + SizeText(Free) + ' is free. Nothing was changed.';
end;

// D540 M1: does the Run value "Ujwalam posting" start this copy's posting monitor?
function PostingRunIsMine(const App: String): Boolean;
var
  Run: String;
begin
  Result := RegQueryStringValue(HKCU, RunKey, PostingRunValue, Run) and (Pos(Lowercase('"' + App + '\'), Lowercase(Run)) = 1);
end;

// D540 M1 "Keep posting when Ujwalam is closed" is on by default: a copy without the posting monitor yet (a fresh
// install, or an update from a version before it) gets it; a copy that has it keeps the user's choice, which the app
// keeps in the Run value (Settings removes the value when the user turns the setting off).
function DecidePosting(const App: String): Boolean;
begin
  Result := (not FileExists(App + '\' + PostingExe)) or PostingRunIsMine(App);
  if Result then
    Log('posting monitor: on after this install')
  else
    Log('posting monitor: off after this install (turned off in Settings)');
end;

// D540 M1: ends this copy's posting monitor the way its tray's Quit does (a polite close of ujwalam-posting.exe, which
// asks the monitor to stop and waits for it). Whatever is left is closed by EnsureClosed with the rest.
procedure ClosePostingMonitor(const App: String);
var
  Pids, Pid: String;
  N, Rc: Integer;
begin
  Pids := ProcessesNamed(App, PostingExe);
  if Pids = '' then
    Exit;
  PostingClosed := True;
  PostingApp := App;
  Log('closing the posting monitor: ' + Pids);
  while Pids <> '' do
  begin
    Pid := Copy(Pids, 1, Pos(' ', Pids) - 1);
    Delete(Pids, 1, Pos(' ', Pids));
    Exec(ExpandConstant('{sys}\taskkill.exe'), '/PID ' + Pid, '', SW_HIDE, ewWaitUntilTerminated, Rc);
  end;
  N := 0;
  repeat
    Sleep(500);
    N := N + 1;
    Pids := ProcessesNamed(App, PostingExe);
  until (Pids = '') or (N >= 30);
end;

function PostingWanted: Boolean;
begin
  Result := PostingOn;
end;

// 2026-12-17: the posting monitor is started from CurStepChanged(ssPostInstall), right after the after-install step
// sets PostRc. It was a [Run] entry without postinstall, whose Check saw PostRc still at -1, so the 1.0.26 update never
// started it (its Setup log has no Run entry for it; the tray only came back at the next sign-in).
// Starts a program of this install as the user who started Setup, without waiting. ExecAsOriginalUser can raise in
// rare cases (the first Setup process died): logged, never a runtime error after a good install. -> True when started.
function StartOwnProgram(Exe, Params, WorkDir, What: String): Boolean;
var
  Rc: Integer;
begin
  Result := False;
  if not FileExists(Exe) then
  begin
    Log(What + ' is not started: ' + Exe + ' is missing');
    Exit;
  end;
  try
    Result := ExecAsOriginalUser(Exe, Params, WorkDir, SW_SHOWNORMAL, ewNoWait, Rc);
    if Result then
      Log(What + ' is started')
    else
      Log(What + ' could not be started: ' + SysErrorMessage(Rc));
  except
    Log(What + ' could not be started: ' + GetExceptionMessage);
    Result := False;
  end;
end;

// Review M3: Ujwalam is started by Setup only when the after-install step ended well and no data move is half done
// (its journal is gone); else the studio would make files where the import still has to put the old ones.
function PostOk: Boolean;
begin
  Result := (PostRc = 0) and (not FileExists(ExpandConstant('{app}\') + Journal));
  if not Result then
    Log('Ujwalam is not started: the last step did not finish (exit ' + IntToStr(PostRc) + ') or a data move is half done');
end;

procedure StartPostingMonitor(App: String);
begin
  if (not PostingOn) or (PostRc <> 0) or FileExists(App + '\' + Journal) then
  begin
    Log('the posting monitor is not started now (it starts at the next sign-in when it is on)');
    Exit;
  end;
  StartOwnProgram(App + '\' + PostingExe, '', App, 'the posting monitor');
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App, From: String;
begin
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  // Not in the folder Setup renames: a working folder inherited from whatever started Setup (the studio's server runs
  // in <root>\program) would make the rename below fail (review HIGH, D481).
  if not SetCurrentDir(ExpandConstant('{tmp}')) then
    Log('could not change the working folder to ' + ExpandConstant('{tmp}'));
  Result := FolderProblem(App);
  if Result <> '' then
    Exit;
  DecideImport(App);
  if WizardSilent and ImportWanted then
    Result := SilentSpaceProblem(App);
  if Result <> '' then
    Exit;
  PostingOn := DecidePosting(App);
  // The posting monitor runs in the background (nobody opened a window for it): closed without asking, started again
  // after the install (StartPostingMonitor).
  ClosePostingMonitor(App);
  Result := EnsureClosed(App, 'Ujwalam');
  // The Ujwalam whose data is moved or copied must be closed too (a file in use would stay behind).
  if (Result = '') and ImportWanted then
    Result := EnsureClosed(ImpFrom, 'The Ujwalam in ' + ImpFrom);
  if (Result = '') and ResumeWanted then
  begin
    From := JsonStr(FileText(App + '\' + Journal), 'from');
    if From <> '' then
      Result := EnsureClosed(From, 'The Ujwalam in ' + From);
  end;
  if Result = '' then
    Result := SetProgramAside(App);
end;

function WantStartup: Boolean;
begin
  Result := WizardIsTaskSelected('startup') or HasParam('/STARTUP');
end;

// A line of the after-install step: logged, and the item it is on shown under the progress bar.
procedure PostLine(const S: String; const Error, FirstLine: Boolean);
var
  P: Integer;
  T: String;
begin
  Log(S);
  P := Pos('[inno-post] ', S);
  if Error or (P = 0) then
    Exit;
  T := Copy(S, P + 12, Length(S));
  if (Pos('done: ', T) = 1) or (Pos('partly: ', T) = 1) or (Pos('conflict: ', T) = 1) or (Pos('failed: ', T) = 1) then
    WizardForm.FilenameLabel.Caption := T;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  App, Prog, Node, Params: String;
  Rc: Integer;
begin
  if CurStep = ssInstall then
    WizardForm.StatusLabel.Caption := 'Installing the program files...';
  if CurStep <> ssPostInstall then
    Exit;
  FilesDone := True;
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  Prog := App + '\' + ProgramDir;
  // The one-folder marker is in already (the last entry of the Files section): the start program runs <root>\program from here on,
  // even if the step below stops.
  Node := Prog + '\runtime\node\node.exe';
  Params := AddQuotes(Prog + '\tools\package\inno-post.mjs') + ' --root ' + AddQuotes(App)
    + ' --source ' + AddQuotes(RemoveBackslashUnlessRoot(ExpandConstant('{src}')))
    + ' --setup ' + AddQuotes(ExpandConstant('{srcexe}'));
  if ImportWanted then
    Params := Params + ' --import-from ' + AddQuotes(ImpFrom) + ' --mode ' + ImpMode + ' --groups ' + AddQuotes(ImpGroups);
  if ResumeWanted then
    Params := Params + ' --resume';
  if (Mode = 'repair') or HasParam('/REPAIR') then
    Params := Params + ' --repair';
  if ImportWanted or ResumeWanted then
    WizardForm.StatusLabel.Caption := 'Bringing your data over (this can take a while)...'
  else
    WizardForm.StatusLabel.Caption := 'Finishing...';
  Log('after-install step: ' + Node + ' ' + Params);
  try
    if not ExecAndLogOutput(Node, Params, Prog, SW_HIDE, ewWaitUntilTerminated, Rc, @PostLine) then
      Rc := -1;
  except
    Log('after-install step: ' + GetExceptionMessage);
    Rc := -1;
  end;
  Log('after-install step exit ' + IntToStr(Rc));
  PostRc := Rc;
  WizardForm.StatusLabel.Caption := 'Finishing...';
  WizardForm.FilenameLabel.Caption := '';
  if DirExists(App + '\' + AsideDir) then
  begin
    WizardForm.StatusLabel.Caption := 'Removing the old program files...';
    DeleteTreeNoLinks(App + '\' + AsideDir);
    if DirExists(App + '\' + AsideDir) then
      Log('the old program files could not all be deleted: ' + App + '\' + AsideDir + ' (Settings > Storage, Setup leftovers)');
  end;
  // Options not chosen this time: what an earlier install made is removed (Setup only adds by itself). Only when the
  // user saw the Options page: a silent update keeps what is there.
  if (not WizardSilent) and (not WantStartup) then
    RegDeleteValue(HKCU, RunKey, 'Ujwalam');
  if (not WizardSilent) and (not WizardIsTaskSelected('startmenu')) then
  begin
    DeleteFile(ExpandConstant('{autoprograms}\Ujwalam.lnk'));
    DeleteFile(ExpandConstant('{autoprograms}\Ujwalam (practice).lnk'));
  end;
  if (not WizardSilent) and (not WizardIsTaskSelected('desktopicon')) then
    DeleteFile(ExpandConstant('{autodesktop}\Ujwalam.lnk'));
  StartPostingMonitor(App);
  // 2026-12-17 review: /STARTAFTER was a [Run] entry without postinstall too, so its Check saw PostRc at -1 and the
  // studio's "Update available" button never got the studio back (since 1.0.5). Started here, after PostRc is set.
  if WizardSilent and HasParam('/STARTAFTER') and PostOk then
    StartOwnProgram(App + '\ujwalam-start.exe', '--live --allow-devices', App, 'Ujwalam');
  if Rc <> 0 then
    SuppressibleMsgBox('Ujwalam was installed, but the last step did not finish (code ' + IntToStr(Rc) + '). Details are in ' + App + '\install.log. Run this Setup again to finish it.' + #13#10#13#10 + 'Each item of your data is in the old folder, the new one, or both: nothing was lost.', mbError, MB_OK, IDOK);
end;

// A failed or cancelled install: the program folder moved aside goes back (what this Setup copied is deleted first).
procedure PutProgramBack;
var
  App, Prog, Aside: String;
begin
  if (not AsideMade) or FilesDone then
    Exit;
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  Prog := App + '\' + ProgramDir;
  Aside := App + '\' + AsideDir;
  if not DirExists(Aside) then
    Exit;
  if DirExists(Prog) then
    DeleteTreeNoLinks(Prog);
  if RenameFile(Aside, Prog) then
  begin
    DeleteFile(Prog + '\' + AsideStamp);
    Log('install did not finish: the program folder from before is back');
  end
  else
    Log('install did not finish, and the program folder from before could not be put back: it is in ' + Aside);
end;

// D540 M1 review: Setup closed the posting monitor before it knew whether Ujwalam could be closed. When the install
// does not go ahead (the user clicked Cancel, Ujwalam could not be closed, an error), the monitor is started again,
// as this user (Setup never runs elevated), from the program that is there now.
procedure RestartPostingMonitor;
begin
  if (not PostingClosed) or (not PostingOn) or FilesDone or (PostingApp = '') then
    Exit;
  Log('install did not finish: the posting monitor is started again (else at the next sign-in)');
  StartOwnProgram(PostingApp + '\' + PostingExe, '', PostingApp, 'the posting monitor');
end;

procedure DeinitializeSetup;
begin
  PutProgramBack;
  RestartPostingMonitor;
end;


function InstallLogExists: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\install.log'));
end;

function ChangelogExists: Boolean;
begin
  Result := FileExists(ExpandConstant('{app}\program\{#ChangelogName}'));
end;

// ---- uninstall ----

procedure URemoveClick(Sender: TObject);
begin
  UList.Enabled := URemove.Checked;
end;

// Keep all data (default) or remove the groups the user ticks. Sets DeleteData (every group: the whole folder) or
// RemoveIds.
procedure AskUninstallData(const App: String);
var
  Form: TSetupForm;
  Head, Note: TNewStaticText;
  Ok: TNewButton;
  Measured: Boolean;
  I, Ticked, Avail: Integer;
begin
  Measured := RunScan(App + '\' + ProgramDir + '\runtime\node\node.exe', App + '\' + ProgramDir + '\tools\package\import-groups.mjs',
    App + '\' + ProgramDir + '\data\install\import-groups.json', App + '\data');
  Form := CreateCustomForm(ScaleX(480), ScaleY(400), False, False);
  try
    Form.Caption := 'Uninstall Ujwalam';
    Head := TNewStaticText.Create(Form);
    Head.Parent := Form;
    Head.AutoSize := False;
    Head.WordWrap := True;
    Head.Left := ScaleX(12);
    Head.Top := ScaleY(12);
    Head.Width := Form.ClientWidth - ScaleX(24);
    Head.Height := ScaleY(30);
    Head.Caption := 'What should happen to your data in ' + App + '\data?';
    UKeep := TNewRadioButton.Create(Form);
    UKeep.Parent := Form;
    UKeep.Left := ScaleX(12);
    UKeep.Top := ScaleY(46);
    UKeep.Width := Form.ClientWidth - ScaleX(24);
    UKeep.Caption := 'Keep all my data (recommended)';
    UKeep.Checked := True;
    UKeep.OnClick := @URemoveClick;
    URemove := TNewRadioButton.Create(Form);
    URemove.Parent := Form;
    URemove.Left := ScaleX(12);
    URemove.Top := ScaleY(68);
    URemove.Width := Form.ClientWidth - ScaleX(24);
    URemove.Caption := 'Remove the data I tick below';
    URemove.OnClick := @URemoveClick;
    UList := TNewCheckListBox.Create(Form);
    UList.Parent := Form;
    UList.Left := ScaleX(12);
    UList.Top := ScaleY(92);
    UList.Width := Form.ClientWidth - ScaleX(24);
    UList.Height := Form.ClientHeight - ScaleY(92 + 90);
    UList.Flat := True;
    FillGroups(UList, Measured, False);
    UList.Enabled := False;
    Note := TNewStaticText.Create(Form);
    Note.Parent := Form;
    Note.AutoSize := False;
    Note.WordWrap := True;
    Note.Left := ScaleX(12);
    Note.Top := Form.ClientHeight - ScaleY(82);
    Note.Width := Form.ClientWidth - ScaleX(24);
    Note.Height := ScaleY(44);
    Note.Caption := 'Kept data is used again by a new install into this folder. Your stream keys in Windows Credential Manager are not touched either way.';
    Ok := TNewButton.Create(Form);
    Ok.Parent := Form;
    Ok.Caption := 'Continue';
    Ok.Width := Form.CalculateButtonWidth(['Continue']);
    Ok.Height := ScaleY(23);
    Ok.Left := Form.ClientWidth - Ok.Width - ScaleX(12);
    Ok.Top := Form.ClientHeight - ScaleY(23 + 10);
    Ok.ModalResult := mrOk;
    Ok.Default := True;
    Form.ActiveControl := Ok;
    Form.ShowModal;
    if URemove.Checked then
    begin
      Ticked := 0;
      Avail := 0;
      for I := 0 to UList.Items.Count - 1 do
      begin
        if UList.ItemEnabled[I] then
          Avail := Avail + 1;
        if UList.Checked[I] then
        begin
          Ticked := Ticked + 1;
          if RemoveIds <> '' then
            RemoveIds := RemoveIds + ',';
          RemoveIds := RemoveIds + GroupIds[I];
        end;
      end;
      if (Ticked > 0) and (Ticked >= Avail) then
      begin
        DeleteData := True;
        RemoveIds := '';
      end;
    end;
  finally
    Form.Free;
  end;
end;

// The shortcuts every copy makes at the same places (the Icons section).
function ShortcutFile(I: Integer): String;
begin
  case I of
    0: Result := ExpandConstant('{autoprograms}\Ujwalam.lnk');
    1: Result := ExpandConstant('{autoprograms}\Ujwalam (practice).lnk');
  else
    Result := ExpandConstant('{autodesktop}\Ujwalam.lnk');
  end;
end;

// Review M6: all copies share this AppId, so Windows lists only the copy installed last (its uninstall key) and the
// shortcuts point at it. When this uninstall is of another copy, the key and the shortcuts belong to that one: they
// are noted here (usUninstall) and put back by RestoreOtherCopy once the uninstaller has removed its own entries.
procedure KeepOtherCopy(const App: String);
var
  Loc, S: String;
  D: Cardinal;
  I, N: Integer;
begin
  // Only a copy that is still there (a folder deleted by hand keeps no entry).
  OtherCurrent := RegQueryStringValue(HKCU, UninstKey, 'InstallLocation', Loc) and (Loc <> '') and (not SamePath(Loc, App))
    and DirExists(Loc) and HoldsUjwalam(Loc);
  if not OtherCurrent then
    Exit;
  Log('Windows lists the Ujwalam in ' + Loc + ', not this one: its entry in Settings > Apps and the shortcuts are kept');
  SetArrayLength(KeyNames, 0);
  if RegGetValueNames(HKCU, UninstKey, KeyNames) then
  begin
    N := GetArrayLength(KeyNames);
    SetArrayLength(KeyStrs, N);
    SetArrayLength(KeyDwords, N);
    SetArrayLength(KeyIsDword, N);
    for I := 0 to N - 1 do
    begin
      KeyIsDword[I] := False;
      KeyStrs[I] := '';
      KeyDwords[I] := 0;
      if RegQueryStringValue(HKCU, UninstKey, KeyNames[I], S) then
        KeyStrs[I] := S
      else if RegQueryDWordValue(HKCU, UninstKey, KeyNames[I], D) then
      begin
        KeyIsDword[I] := True;
        KeyDwords[I] := D;
      end;
    end;
  end;
  for I := 0 to 2 do
    if FileExists(ShortcutFile(I)) then
      CopyFile(ShortcutFile(I), ExpandConstant('{tmp}\keep-') + IntToStr(I) + '.lnk', False);
end;

procedure RestoreOtherCopy;
var
  I: Integer;
  K: String;
begin
  if not OtherCurrent then
    Exit;
  for I := 0 to GetArrayLength(KeyNames) - 1 do
    if KeyIsDword[I] then
      RegWriteDWordValue(HKCU, UninstKey, KeyNames[I], KeyDwords[I])
    else
      RegWriteStringValue(HKCU, UninstKey, KeyNames[I], KeyStrs[I]);
  for I := 0 to 2 do
  begin
    K := ExpandConstant('{tmp}\keep-') + IntToStr(I) + '.lnk';
    if FileExists(K) and (not FileExists(ShortcutFile(I))) then
      CopyFile(K, ShortcutFile(I), True);
  end;
  Log('the other copy''s entry in Settings > Apps and its shortcuts were put back');
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  App, Run: String;
  F: TFindRec;
  Rc: Integer;
begin
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  if CurUninstallStep = usUninstall then
  begin
    // D540 M1: the posting monitor ends first (its files are removed below), and it no longer starts at sign-in.
    ClosePostingMonitor(App);
    if PostingRunIsMine(App) then
      RegDeleteValue(HKCU, RunKey, PostingRunValue);
    InitGroups;
    RemoveIds := '';
    if UninstallSilent then
    begin
      DeleteData := HasParam('/DELETEDATA');
      RemoveIds := ParamValue('DELETEGROUPS');
    end
    else if DirExists(App + '\data') then
      AskUninstallData(App);
    // The chosen groups go now, while the program (its Node.js) is still there; only inside App\data
    // (import-groups.mjs removeGroups checks every path).
    if (not DeleteData) and (RemoveIds <> '') and DirExists(App + '\data') then
    begin
      Log('removing these groups of ' + App + '\data: ' + RemoveIds);
      try
        if not ExecAndLogOutput(App + '\' + ProgramDir + '\runtime\node\node.exe', AddQuotes(App + '\' + ProgramDir + '\tools\package\import-groups.mjs')
          + ' remove --data ' + AddQuotes(App + '\data') + ' --groups ' + AddQuotes(RemoveIds) + ' --groups-file '
          + AddQuotes(App + '\' + ProgramDir + '\data\install\import-groups.json'), ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Rc, nil) then
          Log('could not remove the chosen groups');
      except
        Log('could not remove the chosen groups: ' + GetExceptionMessage);
      end;
    end;
    // "Start Ujwalam when Windows starts": removed only when it starts this install (review M6).
    if RegQueryStringValue(HKCU, RunKey, 'Ujwalam', Run) and (Pos(Lowercase('"' + App + '\'), Lowercase(Run)) = 1) then
      RegDeleteValue(HKCU, RunKey, 'Ujwalam');
    KeepOtherCopy(App);
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    RestoreOtherCopy;
    // The program folder and what runs left in it, a copy aside left by a stopped Setup, version folders of the
    // 1.0.2/1.0.3 layout (a folder holding release.json directly in the install folder) and what a stopped delete of
    // one left (.setup-old-<version>; only this installer's own prefix).
    DeleteTreeNoLinks(App + '\' + ProgramDir);
    if DirExists(App + '\' + AsideDir) then
      DeleteTreeNoLinks(App + '\' + AsideDir);
    if FindFirst(App + '\*', F) then
    begin
      try
        repeat
          if ((F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and (F.Name <> '.') and (F.Name <> '..') and (CompareText(F.Name, 'data') <> 0) and (FileExists(App + '\' + F.Name + '\release.json') or (CompareText(Copy(F.Name, 1, Length(AsidePrefix)), AsidePrefix) = 0)) then
            DeleteTreeNoLinks(App + '\' + F.Name);
        until not FindNext(F);
      finally
        FindClose(F);
      end;
    end;
    if DeleteData then
      DeleteTreeNoLinks(App + '\data');
    RemoveDir(App);
  end;
end;

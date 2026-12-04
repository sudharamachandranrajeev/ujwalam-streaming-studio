; SPDX-License-Identifier: GPL-3.0-or-later
; Ujwalam installer (Inno Setup 6, 2026-12-04; built by tools/package/inno-setup.mjs, never by hand). A normal Windows
; installer for one user, no admin rights: Welcome, choose a folder, copy settings from the old install (only when one
; is found), shortcuts, Install, Finish with "Start Ujwalam". Listed in Settings > Apps, where it is uninstalled.
;
; Layout of the folder the user picks (<root>, the same as the old setup's %LOCALAPPDATA%\Ujwalam):
;   <root>\<version>\       this build (Setup copies it)
;   <root>\current.txt      the version that runs, previous.txt the one before (tools/package/inno-post.mjs)
;   <root>\ujwalam-start.exe, Ujwalam.cmd, ujwalam.ico   the start program the shortcuts run
;   <root>\data\            the user's settings, projects and history (made by the app; Setup never overwrites it)
; The app finds <root> from where its files are (services/common/install-root.mjs). The old install in
; %LOCALAPPDATA%\Ujwalam is never changed: its data folder is only read when the user ticks "Copy my settings".
;
; Defines (ISCC /D...): AppVersion (X.Y.Z), VersionDir (the version folder's name), NumVersion (X.Y.Z.B for the exe's
; version info), Stage (the staged build), IconFile, OutDir, OutName.
;
; Command line extras (besides Inno's own /SILENT, /VERYSILENT, /DIR=, /CLOSEAPPLICATIONS, /SUPPRESSMSGBOXES):
;   /NOCOPY       do not copy settings from an old install
;   /STARTAFTER   start Ujwalam when a silent install ends (the studio's "Update available" button)
;   uninstaller: /DELETEDATA   also delete the data folder in a silent uninstall (asked otherwise; default keep)

#ifndef AppVersion
  #error AppVersion is not defined (build with tools/package/inno-setup.mjs)
#endif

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
UsePreviousAppDir=yes
DisableDirPage=auto
DisableProgramGroupPage=yes
DisableWelcomePage=no
DisableReadyPage=no
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
WizardStyle=modern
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
SelectDirLabel3=Ujwalam and its settings will be kept in this folder. Pick an empty folder or a new one.
FinishedLabel=Ujwalam is installed. You can start it from the Start menu or the desktop shortcut.

[Tasks]
Name: "desktopicon"; Description: "Put a Ujwalam shortcut on the desktop"; GroupDescription: "Shortcuts:"

[Files]
Source: "{#Stage}\*"; DestDir: "{app}\{#VersionDir}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "{#Stage}\ujwalam-start.exe"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\Ujwalam.cmd"; DestDir: "{app}"; Flags: ignoreversion
Source: "{#Stage}\ujwalam.ico"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
; The taskbar id must match taskbarid::kId (app/studio/src/taskbar_id.h; tests/taskbar-id.test.mjs).
Name: "{autoprograms}\Ujwalam"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam (going live still needs a Start stream click)"; AppUserModelID: "Ujwalam.Studio"
Name: "{autoprograms}\Ujwalam (practice)"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam practice: devices on, no streaming"; AppUserModelID: "Ujwalam.Studio"
Name: "{autodesktop}\Ujwalam"; Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; IconFilename: "{app}\ujwalam.ico"; Comment: "Ujwalam (going live still needs a Start stream click)"; AppUserModelID: "Ujwalam.Studio"; Tasks: desktopicon

[Run]
Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; Description: "Start Ujwalam"; Flags: postinstall nowait skipifsilent
Filename: "{app}\ujwalam-start.exe"; Parameters: "--live --allow-devices"; WorkingDir: "{app}"; Flags: nowait; Check: StartAfterSilent

[UninstallDelete]
Type: files; Name: "{app}\current.txt"
Type: files; Name: "{app}\previous.txt"
Type: files; Name: "{app}\install.log"
Type: files; Name: "{app}\current.txt.new"
Type: filesandordirs; Name: "{app}\{#VersionDir}"

[Code]
var
  CopyPage: TInputOptionWizardPage;
  CopyWanted: Boolean;
  DeleteData: Boolean;

function HasParam(const Name: String): Boolean;
var
  I: Integer;
begin
  Result := False;
  for I := 1 to ParamCount do
    if CompareText(ParamStr(I), Name) = 0 then
      Result := True;
end;

procedure ExitProcess(uExitCode: Cardinal); external 'ExitProcess@kernel32.dll stdcall';

// The "Update available" button of 1.0.1 and older runs a newer Ujwalam-Setup-<version>.exe hidden, with the old
// setup's arguments (--update --quiet --next-start --install-root <root>), as a child that dies with the studio. This
// installer must never run that way: it stops at once and changes nothing, with exit code 15, which those versions
// show as "Ujwalam is open, so its start program could not be updated for this version. Close Ujwalam, then run
// <this file> to finish the update. Nothing you use was changed." Run by hand, it then installs normally.
function InitializeSetup: Boolean;
begin
  Result := True;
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

function FolderIsEmpty(const Dir: String): Boolean;
var
  F: TFindRec;
begin
  Result := True;
  if FindFirst(AddBackslash(Dir) + '*', F) then
  begin
    try
      repeat
        if (F.Name <> '.') and (F.Name <> '..') then
          Result := False;
      until (not Result) or (not FindNext(F));
    finally
      FindClose(F);
    end;
  end;
end;

// Why this folder cannot be used, or '' when it can: never the old install's folder (it stays untouched), never a
// folder that already holds other files (its data folder would be mixed with Ujwalam's, and an uninstall that deletes
// settings would take it).
function FolderProblem(const Dir: String): String;
begin
  Result := '';
  if OldInstallFound and (SamePath(Dir, OldRoot) or IsInside(Dir, OldRoot)) then
    Result := 'This folder holds your old Ujwalam install, which Setup leaves as it is. Please pick another folder, for example ' + ExpandConstant('{localappdata}\Programs\Ujwalam') + '.'
  else if DirExists(Dir) and (not FileExists(AddBackslash(Dir) + 'current.txt')) and (not FolderIsEmpty(Dir)) then
    Result := 'This folder already has other files in it. Please pick an empty folder or a new one (Setup makes it for you).';
end;

procedure InitializeWizard;
begin
  CopyPage := CreateInputOptionPage(wpSelectDir,
    'Your settings from the old install',
    'An earlier Ujwalam is installed in ' + OldRoot + '.',
    'Setup can copy your settings, projects, profile and history (the data folder) into the new folder. The old folder is not changed: it is only read. Your stream keys stay in Windows Credential Manager, so they keep working.' + #13#10#13#10 + 'Copying can take a few minutes if you keep many recordings.',
    False, False);
  CopyPage.Add('Copy my settings from the old install');
  CopyPage.Values[0] := not HasParam('/NOCOPY');
end;

function ShouldSkipPage(PageID: Integer): Boolean;
begin
  Result := False;
  if PageID = CopyPage.ID then
    Result := (not OldInstallFound) or DirExists(AddBackslash(WizardDirValue) + 'data');
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  P: String;
begin
  Result := True;
  if CurPageID = wpSelectDir then
  begin
    P := FolderProblem(WizardDirValue);
    if P <> '' then
    begin
      MsgBox(P, mbError, MB_OK);
      Result := False;
    end;
  end;
end;

// Process ids (space separated) of programs running from inside Root, by path; '?' when the list cannot be read.
function ProcessesUnder(const Root: String): String;
var
  Locator, Svc, Items, Item: Variant;
  I, Pid: Integer;
  Exe, R: String;
begin
  Result := '';
  R := Lowercase(AddBackslash(Root));
  try
    Locator := CreateOleObject('WbemScripting.SWbemLocator');
    Svc := Locator.ConnectServer('.', 'root\CIMV2');
    Items := Svc.ExecQuery('SELECT ProcessId, ExecutablePath FROM Win32_Process');
    for I := 0 to Items.Count - 1 do
    begin
      Item := Items.ItemIndex(I);
      if not VarIsNull(Item.ExecutablePath) then
      begin
        Exe := Item.ExecutablePath;
        Exe := Lowercase(Exe);
        if Pos(R, Exe) = 1 then
        begin
          Pid := Item.ProcessId;
          Result := Result + IntToStr(Pid) + ' ';
        end;
      end;
    end;
  except
    Result := '?';
  end;
end;

// Ends every program running from Root: a polite close first (like clicking the window's X), then, after 30 s, a
// forced stop. True when none is left.
function CloseUnder(const Root: String): Boolean;
var
  Pids, Pid: String;
  I, Rc: Integer;
begin
  Pids := ProcessesUnder(Root);
  for I := 1 to 2 do
  begin
    while Pids <> '' do
    begin
      Pid := Copy(Pids, 1, Pos(' ', Pids) - 1);
      Delete(Pids, 1, Pos(' ', Pids));
      if I = 1 then
        Exec(ExpandConstant('{sys}\taskkill.exe'), '/PID ' + Pid, '', SW_HIDE, ewWaitUntilTerminated, Rc)
      else
        Exec(ExpandConstant('{sys}\taskkill.exe'), '/F /T /PID ' + Pid, '', SW_HIDE, ewWaitUntilTerminated, Rc);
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
  Result := (Pids = '') or (Pids = '?');
end;

// Ujwalam open in Root: close it (silent with /CLOSEAPPLICATIONS: at once; otherwise after the user's OK). '' when
// it is closed or was not open, else the message that stops Setup.
function EnsureClosed(const Root, What: String): String;
var
  Pids: String;
begin
  Result := '';
  Pids := ProcessesUnder(Root);
  if (Pids = '') or (Pids = '?') then
    Exit;
  if WizardSilent then
  begin
    if not HasParam('/CLOSEAPPLICATIONS') then
    begin
      Result := What + ' is open. Close it and run Setup again.';
      Exit;
    end;
  end
  else if MsgBox(What + ' is still open.' + #13#10#13#10 + 'Click OK and Setup closes it for you (as if you closed its window). Click Cancel to stop, close it yourself, and run Setup again.', mbConfirmation, MB_OKCANCEL) <> IDOK then
  begin
    Result := 'Setup stopped: close ' + What + ' first, then run Setup again. Nothing was changed.';
    Exit;
  end;
  if not CloseUnder(Root) then
    Result := What + ' could not be closed. Close it yourself (or restart the PC), then run Setup again. Nothing was changed.';
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App: String;
begin
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  Result := FolderProblem(App);
  if Result <> '' then
    Exit;
  CopyWanted := OldInstallFound and (not DirExists(App + '\data')) and CopyPage.Values[0] and (not HasParam('/NOCOPY'));
  Result := EnsureClosed(App, 'Ujwalam');
  if (Result = '') and CopyWanted then
    Result := EnsureClosed(OldRoot, 'The old Ujwalam (in ' + OldRoot + ')');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  App, Ver, Node, Params: String;
  Rc: Integer;
begin
  if CurStep <> ssPostInstall then
    Exit;
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  Ver := App + '\{#VersionDir}';
  Node := Ver + '\runtime\node\node.exe';
  Params := AddQuotes(Ver + '\tools\package\inno-post.mjs') + ' --root ' + AddQuotes(App) + ' --version {#VersionDir}'
    + ' --source ' + AddQuotes(RemoveBackslashUnlessRoot(ExpandConstant('{src}')));
  if CopyWanted then
  begin
    Params := Params + ' --copy-from ' + AddQuotes(OldRoot);
    WizardForm.StatusLabel.Caption := 'Copying your settings from the old install...';
  end
  else
    WizardForm.StatusLabel.Caption := 'Finishing...';
  Log('after-install step: ' + Node + ' ' + Params);
  if not Exec(Node, Params, Ver, SW_HIDE, ewWaitUntilTerminated, Rc) then
    Rc := -1;
  Log('after-install step exit ' + IntToStr(Rc));
  if Rc <> 0 then
    SuppressibleMsgBox('Ujwalam was copied, but the last step did not finish (code ' + IntToStr(Rc) + '). Details are in ' + App + '\install.log. Run this Setup again to repair it.' + #13#10#13#10 + 'Your old install was not changed.', mbError, MB_OK, IDOK);
end;

function StartAfterSilent: Boolean;
begin
  Result := WizardSilent and HasParam('/STARTAFTER');
end;

// ---- uninstall ----

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  App: String;
  F: TFindRec;
begin
  App := RemoveBackslashUnlessRoot(ExpandConstant('{app}'));
  if CurUninstallStep = usUninstall then
  begin
    if UninstallSilent then
      DeleteData := HasParam('/DELETEDATA')
    else
      DeleteData := MsgBox('Keep your Ujwalam settings?' + #13#10#13#10 + 'Click Yes to keep them (recommended): your settings, projects, profile and history stay in ' + App + '\data, and a new install into this folder uses them again.' + #13#10#13#10 + 'Click No to delete them too. Your stream keys in Windows Credential Manager are not touched either way.', mbConfirmation, MB_YESNO or MB_DEFBUTTON1) = IDNO;
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    // Version folders the install left behind (older versions, files made at run time).
    if FindFirst(App + '\*', F) then
    begin
      try
        repeat
          if ((F.Attributes and FILE_ATTRIBUTE_DIRECTORY) <> 0) and (F.Name <> '.') and (F.Name <> '..') and FileExists(App + '\' + F.Name + '\release.json') then
            DelTree(App + '\' + F.Name, True, True, True);
        until not FindNext(F);
      finally
        FindClose(F);
      end;
    end;
    if DeleteData then
      DelTree(App + '\data', True, True, True);
    RemoveDir(App);
  end;
end;

; Argus was called Jarvis until 1.20: a new exe and uninstall entry. The first Argus installer on a PC takes the old app
; out (its own silent uninstaller, which never deletes user data) and installs Argus INTO THE OLD FOLDER
; (%LOCALAPPDATA%\Jarvis), unless the user picked another folder by hand: Windows Firewall's allow rules name
; <folder>\resources\core\node.exe, so a new path would block the phone and paired PCs until someone clicks Allow, and
; a silent update has nobody there. Later updates find that folder again (Software\Argus\Argus). A fresh PC gets
; %LOCALAPPDATA%\Argus. It keeps "start when I sign in" as it was and renames the shortcuts to Argus's Chrome. Chats,
; settings, models and sign-ins are outside the install folder and stay where they are (core/src/util/appdirs.ts);
; `voice-browser` (Google Voice's sign-in) lives in the old folder and survives both uninstallers, which delete their
; own files by name.
;
; It also starts Argus after a silent install that replaced Jarvis: a paired laptop on 1.19 or older updates itself
; with a script that afterwards starts jarvis-desktop.exe, which is gone by then.
;
; Closing the running app: Tauri's own check (CheckIfAppIsRunning) gives up when RestartManager's RmShutdown reports a
; failure, even when the app did close (seen on a Windows on Arm runner: Argus stopped cleanly, the silent uninstall
; still aborted). ArgusCloseApp below closes it first, ignores that report, and waits until the exe and the core's
; node.exe are free, so the template's check then finds nothing running.
;
; These macros are expanded inside Tauri's installer.nsi (Section Install / Uninstall), so $0-$3 and $R0-$R3 are
; free here: the template only uses them after or inside its own macros. scripts/installer-test.ps1 checks all of
; this on a GitHub runner (.github/workflows/installer.yml).

Var OldJarvisDir
Var OldJarvisAutostart

!define ARGUS_RUNKEY "Software\Microsoft\Windows\CurrentVersion\Run"
; Task Manager's Startup tab: a 12-byte value per Run entry, its first byte 3 when the user switched it off there.
!define ARGUS_APPROVEDKEY "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"

; True (in $2 = 0) when `file` is missing or can be opened for writing, i.e. no running process has it as its image.
!macro ArgusFileFree file
  ${If} ${FileExists} "${file}"
    ClearErrors
    FileOpen $3 "${file}" a
    ${If} ${Errors}
      StrCpy $2 1
    ${Else}
      FileClose $3
    ${EndIf}
  ${EndIf}
!macroend

; Close the app at `dir` (exe `exe`, shown as `name`): asks in a window (Cancel aborts), closes it without asking when
; silent or passive. Then waits up to 30 s for the exe and the core's node.exe to be free.
!macro ArgusCloseApp dir exe name
  !insertmacro RestartManager_StartSession $R0
  ${If} $R0 != ""
    !insertmacro RestartManager_RegisterFile $R0 "${dir}\${exe}"
    System::Call 'RSTRTMGR::RmGetList(p R0, *i .r1, *i .r2, p 0, *i .r3) i .r0'
    ${If} $0 = ${ERROR_MORE_DATA}
      ${IfNot} ${Silent}
      ${AndIf} $PassiveMode <> 1
        nsis_tauri_utils::StrReplace "$(appRunningOkKill)" "{{product_name}}" "${name}"
        Pop $R2
        ${If} ${Cmd} `MessageBox MB_OKCANCEL|MB_ICONINFORMATION "$R2" IDCANCEL`
          !insertmacro RestartManager_EndSession $R0
          Abort
        ${EndIf}
      ${EndIf}
      ; Its result isn't trusted (see the top): the wait below decides.
      System::Call 'RSTRTMGR::RmShutdown(p R0, i ${RmForceShutdown}, p 0) i .r0'
    ${EndIf}
    !insertmacro RestartManager_EndSession $R0
  ${EndIf}
  StrCpy $1 0
  ${DoWhile} $1 < 60
    StrCpy $2 0
    !insertmacro ArgusFileFree "${dir}\${exe}"
    !insertmacro ArgusFileFree "${dir}\resources\core\node.exe"
    ${If} $2 = 0
      ${Break}
    ${EndIf}
    Sleep 500
    IntOp $1 $1 + 1
  ${Loop}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $OldJarvisDir ""
  StrCpy $OldJarvisAutostart ""
  ReadRegStr $R0 HKCU "Software\jarvis\Jarvis" ""
  ${If} $R0 == ""
    StrCpy $R0 "$LOCALAPPDATA\Jarvis" ; where every Jarvis was installed by default
  ${EndIf}
  ${If} ${FileExists} "$R0\jarvis-desktop.exe"
  ${AndIf} ${FileExists} "$R0\uninstall.exe"
    StrCpy $OldJarvisDir $R0
    DetailPrint "Replacing Jarvis (this app's old name). Your chats, settings and sign-ins stay."

    !insertmacro ArgusCloseApp "$OldJarvisDir" "jarvis-desktop.exe" "Jarvis"

    ; Read before the uninstaller deletes it. Absent = the user switched "start when I sign in" off.
    ReadRegStr $OldJarvisAutostart HKCU "${ARGUS_RUNKEY}" "Jarvis"
    ${If} $OldJarvisAutostart == ""
      ; The autostart plugin writes HKLM's instead when the app ran as administrator (64-bit view: SetContext).
      ReadRegStr $OldJarvisAutostart HKLM "${ARGUS_RUNKEY}" "Jarvis"
    ${EndIf}

    ; _?= runs the uninstaller in place, so ExecWait really waits for it (it can't delete itself then).
    ; Silent, it never deletes app data (that's a box to tick in its window).
    StrCpy $0 ""
    ClearErrors
    ExecWait '"$OldJarvisDir\uninstall.exe" /S _?=$OldJarvisDir' $0
    ${If} ${Errors}
      StrCpy $0 "not started"
    ${EndIf}

    ${If} ${FileExists} "$OldJarvisDir\jarvis-desktop.exe"
    ${AndIf} $0 != 0
      ; Nothing was removed (it stops before deleting anything when Jarvis can't be closed). Stop here rather than
      ; leave two copies of the app: Jarvis keeps working, and a laptop's update script starts it again.
      StrCpy $R1 "Couldn't remove Jarvis (code $0). Close Jarvis and run this installer again."
      ${If} ${Silent}
        System::Call 'kernel32::AttachConsole(i -1)i.r1'
        ${If} $1 <> 0
          System::Call 'kernel32::GetStdHandle(i -11)i.r1'
          FileWrite $1 "$R1$\n"
        ${EndIf}
        Abort
      ${EndIf}
      Abort $R1
    ${EndIf}

    ; Whatever the uninstaller left (it can't delete itself, and skips files that were still in use), before
    ; Argus's own files land here.
    Delete "$OldJarvisDir\uninstall.exe"
    Delete /REBOOTOK "$OldJarvisDir\jarvis-desktop.exe"
    RMDir /r "$OldJarvisDir\resources"
    RMDir /r "$OldJarvisDir\updates"
    DeleteRegValue HKCU "${ARGUS_RUNKEY}" "Jarvis"
    DeleteRegValue HKLM "${ARGUS_RUNKEY}" "Jarvis" ; only works as administrator; Argus's goes in HKCU below
    DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Jarvis"
    DeleteRegKey HKCU "Software\jarvis\Jarvis"
    DeleteRegKey /ifempty HKCU "Software\jarvis"

    ; Into the old folder, unless the user chose a folder by hand (see the top).
    ${If} $INSTDIR == "$LOCALAPPDATA\${PRODUCTNAME}"
      StrCpy $INSTDIR $OldJarvisDir
      SetOutPath "$INSTDIR"
      RMDir "$LOCALAPPDATA\${PRODUCTNAME}" ; the template's SetOutPath made it; only when empty
    ${Else}
      RMDir "$OldJarvisDir" ; only when nothing is left in it: voice-browser and agent-browser stay
    ${EndIf}
  ${EndIf}

  ; An Argus update while Argus runs (a main PC, by hand): close it here, before the template's own check.
  !insertmacro ArgusCloseApp "$INSTDIR" "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Keep a copy of this installer next to the app, so this PC can hand the same version to a paired laptop
  ; ("update from my main PC", core/src/updates.ts serves <app>\updates\Argus-Setup.exe).
  StrCmp "$EXEPATH" "$INSTDIR\updates\Argus-Setup.exe" argus_copy_done
  CreateDirectory "$INSTDIR\updates"
  Delete "$INSTDIR\updates\Argus-Setup.exe"
  CopyFiles /SILENT "$EXEPATH" "$INSTDIR\updates\Argus-Setup.exe"
  argus_copy_done:

  ${If} $OldJarvisDir != ""
    ; The app never turns this on by itself again (desktop.json's first-run flag is kept: same identifier), so carry
    ; it over as it was, in the plugin's own format, and Task Manager's on/off state with it.
    ${If} $OldJarvisAutostart != ""
      WriteRegStr HKCU "${ARGUS_RUNKEY}" "Argus" '"$INSTDIR\${MAINBINARYNAME}.exe" --autostart'
      System::Alloc 64
      Pop $1
      System::Call 'advapi32::RegGetValueW(p 0x80000001, w "${ARGUS_APPROVEDKEY}", w "Jarvis", i 0x08, p 0, p r1, *i 64 r2) i .r0'
      ${If} $0 = 0
        System::Call 'advapi32::RegSetKeyValueW(p 0x80000001, w "${ARGUS_APPROVEDKEY}", w "Argus", i 3, p r1, i r2) i .r0'
      ${EndIf}
      System::Free $1
    ${EndIf}
    DeleteRegValue HKCU "${ARGUS_APPROVEDKEY}" "Jarvis"

    ${If} ${FileExists} "$SMPROGRAMS\Jarvis's Chrome.lnk"
      Delete "$SMPROGRAMS\Argus's Chrome.lnk"
      Rename "$SMPROGRAMS\Jarvis's Chrome.lnk" "$SMPROGRAMS\Argus's Chrome.lnk"
    ${EndIf}
    ${If} ${FileExists} "$DESKTOP\Jarvis's Chrome.lnk"
      Delete "$DESKTOP\Argus's Chrome.lnk"
      Rename "$DESKTOP\Jarvis's Chrome.lnk" "$DESKTOP\Argus's Chrome.lnk"
    ${EndIf}

    ; A silent install that replaced Jarvis starts Argus (unless /R asks .onInstSuccess to): the old updater would
    ; start jarvis-desktop.exe, which is gone. The window installer has its own "Run Argus" box.
    ${If} ${Silent}
      ClearErrors
      ${GetOptions} $CMDLINE "/R" $R0
      ${If} ${Errors}
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; Close Argus here, so the template's check right after finds nothing running (see the top).
  !insertmacro ArgusCloseApp "$INSTDIR" "${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Delete "$INSTDIR\updates\Argus-Setup.exe"
  RMDir "$INSTDIR\updates"
!macroend

; Whacky Dub - custom installer behavior
;
; Persistent user-content folders (resolved next to the exe in the install
; directory so the user controls which drive holds large files):
;   Sound Effects, Music, CustomPacks, CustomEmojis
;
; Bundled defaults are staged by electron-builder under:
;   $INSTDIR\resources\defaults\  (Music, Sound Effects, CustomPacks\WhackyDub,
;                                  CustomEmojis\<3 example files>)
; customInstall copies them into $INSTDIR on every install/update. This is how
; we support "only-if-missing" vs "overwrite modified files" without ever
; touching extra files the user added themselves.
;
; Behavior:
;   - Install / update: ask whether to overwrite modified shipped files.
;       Default = NO (keep modified / add missing only). Extra user-added files
;       are NEVER touched either way. Silent installs (/S) default to NO.
;   - Uninstall: the app's own files are deleted but the four persistent
;       folders are left in place on update (--updated). On a deliberate
;       uninstall the user is asked whether to keep or delete them.
;
; Fresh-install default location (mirrors Whacky Hub):
;   - keep an existing WhackyDub InstallLocation or an explicit /D= override
;   - else, if Whacky Hub is installed inside a folder named "WhackySuite",
;     install side-by-side in that same WhackySuite folder
;   - else default to C:\Games\WhackySuite\WhackyDub (creating WhackySuite)

!ifndef WHACKYDUB_INSTALL_DIR
  !define WHACKYDUB_INSTALL_DIR "C:\Games\WhackySuite\WhackyDub"
!endif

; Whacky Hub's install-registry key (win.whacky.hub, used to detect a shared
; WhackySuite parent on this machine). Read-only; never written.
!ifndef WHACKYHUB_REGISTRY_KEY
  !define WHACKYHUB_REGISTRY_KEY "Software\65f38fd0-1f3b-5caf-8cc4-b5ac9e2e1fbe"
!endif

!macro customInit
  ; Keep an existing installation path (or an explicit /D= override).
  ReadRegStr $0 HKLM "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${If} $0 == ""
    ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
  ${EndIf}
  ${If} $0 != ""
    Goto wd_init_done
  ${EndIf}

  !insertmacro GetDParameter $1
  ${If} $1 != ""
    Goto wd_init_done
  ${EndIf}

  ; Default: install next to Whacky Hub when Hub lives inside a WhackySuite folder.
  StrCpy $INSTDIR "${WHACKYDUB_INSTALL_DIR}"

  ReadRegStr $2 HKLM "${WHACKYHUB_REGISTRY_KEY}" InstallLocation
  ${If} $2 == ""
    ReadRegStr $2 HKCU "${WHACKYHUB_REGISTRY_KEY}" InstallLocation
  ${EndIf}
  ${If} $2 == ""
    Goto wd_init_done
  ${EndIf}

  ${StdUtils.GetParentPath} $3 $2
  ${StdUtils.GetFileNamePart} $4 $3
  ${If} $4 == "WhackySuite"
    StrCpy $INSTDIR "$3\${APP_FILENAME}"
  ${EndIf}

  wd_init_done:
!macroend

; The uninstaller build never inserts customPageAfterChangeDir. Defining the
; function there would leave it unreferenced, and electron-builder treats the
; resulting NSIS warning 6010 as an error.
!ifndef BUILD_UNINSTALLER
Function whackyDubInstFilesPre
  ; Remember the folder chosen in the directory page.
  StrCpy $5 $INSTDIR

  ; Keep electron-builder's own pre-function referenced and preserve its
  ; normal behavior of appending the app folder when needed.
  !ifdef allowToChangeInstallationDirectory
    Call instFilesPre
  !endif

  ; Trim trailing backslashes from the originally chosen path, leaving drive
  ; roots intact.
  StrLen $1 $5
wd_trim_loop:
  IntCmp $1 4 wd_trim_done wd_trim_done wd_trim_check
wd_trim_check:
  StrCpy $0 $5 1 -1
  StrCmp $0 "\" wd_trim_strip wd_trim_done
wd_trim_strip:
  StrCpy $5 $5 -1
  IntOp $1 $1 - 1
  Goto wd_trim_loop
wd_trim_done:

  ; The chosen folder is already a dedicated WhackyDub folder: install there
  ; instead of the nested path electron-builder appended.
  StrCpy $0 $5 10 -10
  StrCmp $0 "\WhackyDub" wd_keep_dir
  StrCpy $0 $5 11 -11
  StrCmp $0 "\Whacky Dub" wd_keep_dir
  Return

wd_keep_dir:
  StrCpy $INSTDIR $5
  Return
FunctionEnd

!macro customPageAfterChangeDir
  ; electron-builder defines this for its own instFilesPre hook. Replace it
  ; rather than redefining it (which NSIS treats as an error), and call the
  ; original function from ours so it stays referenced.
  !ifdef MUI_PAGE_CUSTOMFUNCTION_PRE
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
  !endif
  !define MUI_PAGE_CUSTOMFUNCTION_PRE whackyDubInstFilesPre
!macroend
!endif

; $R8 = "1" to overwrite modified shipped files, "0" to keep modified (only add missing).

!macro customInstall
  ; Default: keep modified files (only add missing). /S stays non-interactive.
  StrCpy $R8 "0"
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 \
    "Overwrite modified Whacky Dub files with the originals from this version?$\r$\n$\r$\nThis applies to shipped Music, Sound Effects, the bundled WhackyDub pack, and the 3 example emojis. Files you added yourself are never touched.$\r$\n$\r$\nYes = replace modified shipped files with the originals.$\r$\nNo (recommended) = keep your modified files; only missing files are added." \
    /SD IDNO IDYES wd_ow_yes IDNO wd_ow_no
  wd_ow_yes:
    StrCpy $R8 "1"
    Goto wd_ow_done
  wd_ow_no:
    StrCpy $R8 "0"
  wd_ow_done:

  ; Whole-folder defaults (copy contents; never delete user-added files).
  ; Music
  IfFileExists "$INSTDIR\resources\defaults\Music\*.*" 0 wd_music_done
    StrCmp $R8 "1" 0 wd_music_keep
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\Music" "$INSTDIR\Music" /E /NFL /NDL /NJH /NJS /NP'
      Goto wd_music_done
    wd_music_keep:
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\Music" "$INSTDIR\Music" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP'
  wd_music_done:

  ; Sound Effects
  IfFileExists "$INSTDIR\resources\defaults\Sound Effects\*.*" 0 wd_sfx_done
    StrCmp $R8 "1" 0 wd_sfx_keep
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\Sound Effects" "$INSTDIR\Sound Effects" /E /NFL /NDL /NJH /NJS /NP'
      Goto wd_sfx_done
    wd_sfx_keep:
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\Sound Effects" "$INSTDIR\Sound Effects" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP'
  wd_sfx_done:

  ; Bundled WhackyDub pack (shipped with the game; user-created packs are untouched)
  IfFileExists "$INSTDIR\resources\defaults\CustomPacks\WhackyDub\*.*" 0 wd_pack_done
    StrCmp $R8 "1" 0 wd_pack_keep
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\CustomPacks\WhackyDub" "$INSTDIR\CustomPacks\WhackyDub" /E /NFL /NDL /NJH /NJS /NP'
      Goto wd_pack_done
    wd_pack_keep:
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\CustomPacks\WhackyDub" "$INSTDIR\CustomPacks\WhackyDub" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP'
  wd_pack_done:

  ; Example emoji files (staged individually)
  IfFileExists "$INSTDIR\resources\defaults\CustomEmojis\*.*" 0 wd_emoji_done
    StrCmp $R8 "1" 0 wd_emoji_keep
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\CustomEmojis" "$INSTDIR\CustomEmojis" /E /NFL /NDL /NJH /NJS /NP'
      Goto wd_emoji_done
    wd_emoji_keep:
      nsExec::Exec 'robocopy "$INSTDIR\resources\defaults\CustomEmojis" "$INSTDIR\CustomEmojis" /E /XC /XN /XO /NFL /NDL /NJH /NJS /NP'
  wd_emoji_done:

  ; The staged defaults are no longer needed at runtime (the app reads the
  ; copies in $INSTDIR). Remove to avoid a duplicate copy of Music/SFX/pack.
  RMDir /r "$INSTDIR\resources\defaults"
!macroend

!macro customRemoveFiles
  ; Distinguish update/reinstall (--updated passed) from a deliberate uninstall.
  ; StdUtils is already included by electron-builder's common header.
  ${StdUtils.TestParameter} $R9 "updated"
  StrCmp "$R9" "true" wd_keep 0

  ; Deliberate uninstall: ask the user. /SD IDYES defaults to Keep for silent runs.
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON1 \
    "Keep your personal files (Sound Effects, Music, Custom Packs, Custom Emojis)?$\r$\n$\r$\nYes - keep them and remove the app$\r$\nNo - delete your personal files too" \
    /SD IDYES IDYES wd_keep IDNO wd_delete_all

  wd_keep:
    ; Update, or uninstall-keep: delete every entry in $INSTDIR except the
    ; persistent folders, and remove $INSTDIR itself if it ends up empty.
    SetOutPath $TEMP
    StrCpy $0 "$INSTDIR\*.*"
    FindFirst $1 $2 $0
    wd_loop:
      StrCmp $2 "" wd_loop_done
      StrCmp $2 "." wd_next
      StrCmp $2 ".." wd_next
      StrCmp $2 "Sound Effects" wd_next
      StrCmp $2 "Music" wd_next
      StrCmp $2 "CustomPacks" wd_next
      StrCmp $2 "CustomEmojis" wd_next
      IfFileExists "$INSTDIR\$2\*.*" wd_dir wd_file
      wd_dir:
        RMDir /r "$INSTDIR\$2"
        Goto wd_next
      wd_file:
        Delete "$INSTDIR\$2"
      wd_next:
        FindNext $1 $2
        Goto wd_loop
    wd_loop_done:
      FindClose $1
      RMDir "$INSTDIR"
      Goto wd_done

  wd_delete_all:
    SetOutPath $TEMP
    RMDir /r $INSTDIR

  wd_done:
!macroend

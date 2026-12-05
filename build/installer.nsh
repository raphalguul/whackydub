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

; Tauri's passive /UPDATE mode skips its maintenance-page downgrade choice.
; Check the actual registered version immediately before it copies any files.
; Manual installs and the portable executable continue down their old paths.
Var HGhubXInstalledVersion
Var HGhubXUpdateOrder

!macro NSIS_HOOK_PREINSTALL
  ${If} $UpdateMode = 1
    ReadRegStr $HGhubXInstalledVersion SHCTX "${UNINSTKEY}" "DisplayVersion"
    StrCpy $HGhubXUpdateOrder 0
    ${If} $HGhubXInstalledVersion != ""
      nsis_tauri_utils::SemverCompare "${VERSION}" $HGhubXInstalledVersion
      Pop $HGhubXUpdateOrder
    ${EndIf}
    ${If} $HGhubXUpdateOrder != 1
      MessageBox MB_ICONSTOP|MB_OK "当前安装版本已变化，请重新打开 HGhubX 后检查更新。" /SD IDOK
      SetErrorLevel 1
      Quit
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Register HGhubX as an optional "Open with" candidate for .json files without
  ; replacing the user's default .json editor ProgID.
  WriteRegStr SHCTX "Software\Classes\.json\OpenWithProgids" "HGhubX.Source" ""
  !insertmacro UPDATEFILEASSOC
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  DeleteRegValue SHCTX "Software\Classes\.json\OpenWithProgids" "HGhubX.Source"
  !insertmacro UPDATEFILEASSOC
!macroend

!macro TM_UPGRADE_FUNCTIONS
Function LockInstallation
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\${BUNDLEID}-setup") p.r0 ?e'
  Pop $1
  StrCpy $InstallerMutex $0
  ${If} $InstallerMutex = 0
  ${OrIf} $1 = 183
    MessageBox MB_OK|MB_ICONEXCLAMATION "另一个安装程序正在运行，请稍后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
FunctionEnd

Function UseExistingInstallation
  ReadRegStr $ExistingInstallDir SHCTX "${MANUPRODUCTKEY}" ""
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $R2 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ReadRegStr $R3 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} "$R1$R2$OldMainBinaryName$R3" == ""
    ; The ordinary uninstaller can leave the directory preference when keeping user data.
    ${If} $ExistingInstallDir == ""
    ${OrIfNot} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
      StrCpy $ExistingInstallDir ""
      Return
    ${EndIf}
  ${EndIf}

  ; The current-user NSIS bundle always records the directory and executable name.
  ${If} $ExistingInstallDir == ""
  ${OrIf} $R1 != '$\"$ExistingInstallDir$\"'
  ${OrIf} $OldMainBinaryName != "${MAINBINARYNAME}.exe"
  ${OrIf} $R3 != '$\"$ExistingInstallDir\uninstall.exe$\"'
  ${OrIfNot} ${FileExists} "$ExistingInstallDir\uninstall.exe"
  ${OrIf} $R2 == ""
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认原安装位置。请核对 ${PRODUCTNAME} 的安装记录后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ; The plugin orders malformed text below every valid version.
  nsis_tauri_utils::SemverCompare "0.0.0-0" $R2
  Pop $R0
  ${If} $R0 = 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法识别已安装的版本，请核对安装记录后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  nsis_tauri_utils::SemverCompare "${VERSION}" $R2
  Pop $R0
  ${If} $R0 != 0
  ${AndIf} $R0 != 1
    MessageBox MB_OK|MB_ICONEXCLAMATION "已安装较新版本或无法识别现有版本，请使用相同或更新的安装包。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}
  ${If} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
    ; A previous upgrade can replace the program even if writing DisplayVersion fails.
    ClearErrors
    GetDLLVersion "$ExistingInstallDir\${MAINBINARYNAME}.exe" $4 $5
    IfErrors installed_binary_invalid
    IntOp $6 $4 >> 16
    IntOp $6 $6 & 65535
    IntOp $7 $4 & 65535
    IntOp $8 $5 >> 16
    IntOp $8 $8 & 65535
    IntOp $9 $5 & 65535
    ${VersionCompare} "${VERSIONWITHBUILD}" "$6.$7.$8.$9" $R0
    ${If} $R0 = 2
      Goto installed_binary_invalid
    ${EndIf}
  ${EndIf}
  StrCpy $INSTDIR $ExistingInstallDir
  Return
  installed_binary_invalid:
    MessageBox MB_OK|MB_ICONEXCLAMATION "现有程序版本较新或无法读取，请使用匹配的安装包。" /SD IDOK
    SetErrorLevel 1
    Quit
FunctionEnd

Function SkipDirectoryForUpgrade
  ${If} $ExistingInstallDir != ""
  ${OrIf} $PassiveMode = 1
    Abort
  ${EndIf}
FunctionEnd

Function ReplaceMainBinary
  ClearErrors
  GetTempFileName $PendingBinary "$INSTDIR"
  IfErrors replace_failed
  SetOverwrite try
  File "/oname=$PendingBinary" "${MAINBINARYSRCPATH}"
  SetOverwrite on
  IfErrors replace_failed

  ; Stage on the same volume so a failed replacement leaves the previous file intact.
  StrCpy $1 20
  replace_attempt:
    System::Call 'kernel32::MoveFileExW(w "$PendingBinary", w "$INSTDIR\${MAINBINARYNAME}.exe", i 9) i.r0'
    ${If} $0 <> 0
      Return
    ${EndIf}
    IntOp $1 $1 - 1
    ${If} $1 > 0
      Sleep 250
      Goto replace_attempt
    ${EndIf}
  replace_failed:
    ${If} $PendingBinary != ""
      Delete "$PendingBinary"
    ${EndIf}
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法写入 ${PRODUCTNAME}。请先关闭正在运行的程序，检查安装目录后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
FunctionEnd
!macroend

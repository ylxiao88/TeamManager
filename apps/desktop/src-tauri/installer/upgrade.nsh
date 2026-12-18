; 统一安装登记中的目录写法：去掉成对引号和末尾反斜杠。
; 旧安装包可能记录为 C:\App、C:\App\ 或 "C:\App"。
!macro TM_NORMALIZE_PATH VAR
  StrCpy $R5 ${VAR} 1
  ${If} $R5 == '$\"'
    StrCpy ${VAR} ${VAR} -1 1
  ${EndIf}
  StrLen $R5 ${VAR}
  ${If} $R5 > 1
    IntOp $R5 $R5 - 1
    StrCpy $R5 ${VAR} 1 $R5
    ${If} $R5 == '\'
      StrCpy ${VAR} ${VAR} -1
    ${EndIf}
  ${EndIf}
!macroend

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

  !insertmacro TM_NORMALIZE_PATH $ExistingInstallDir
  !insertmacro TM_NORMALIZE_PATH $R1
  !insertmacro TM_NORMALIZE_PATH $R3

  ${If} "$R1$R2$OldMainBinaryName$R3" == ""
    ; 没有卸载登记：全新安装，或卸载时保留用户数据留下的目录偏好。
    ; 只有主程序仍在登记目录时才原地升级，否则按全新安装处理。
    ${If} $ExistingInstallDir == ""
    ${OrIfNot} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
      StrCpy $ExistingInstallDir ""
      Return
    ${EndIf}
    StrCpy $OldMainBinaryName "${MAINBINARYNAME}.exe"
    Goto existing_directory_ready
  ${EndIf}

  ; 旧版安装包可能缺少目录偏好、引号或 MainBinaryName。
  ; 优先使用仍装有主程序的目录偏好，其次 InstallLocation，最后卸载程序所在目录。
  ${If} $ExistingInstallDir == ""
  ${OrIfNot} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
    StrCpy $ExistingInstallDir $R1
  ${EndIf}
  ${If} $ExistingInstallDir == ""
  ${OrIfNot} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
    ${If} $R3 != ""
      ${GetParent} "$R3" $ExistingInstallDir
      !insertmacro TM_NORMALIZE_PATH $ExistingInstallDir
    ${EndIf}
  ${EndIf}
  ${If} $ExistingInstallDir == ""
  ${OrIfNot} ${FileExists} "$ExistingInstallDir\${MAINBINARYNAME}.exe"
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法确认原安装位置。请核对 ${PRODUCTNAME} 的安装记录后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
  ${EndIf}

  ${If} $OldMainBinaryName == ""
    StrCpy $OldMainBinaryName "${MAINBINARYNAME}.exe"
  ${EndIf}

  ; 旧登记缺少 DisplayVersion 时不比较版本号，仍由下方可执行文件版本校验防止降级。
  ${If} $R2 == ""
    Goto existing_directory_ready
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

  existing_directory_ready:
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

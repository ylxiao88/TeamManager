!macro TM_UPGRADE_FUNCTIONS

; 追加一行安装日志到 %TEMP%\TeamManager-install.log。
; NSIS 的 FileOpen "a" 在此版本会截断文件，改为在内存中累积后整体重写。
; 调用前 push 文本；函数不修改调用方寄存器。
Function TMWriteLog
  Exch $R9
  Push $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  Push $6
  Push $7
  ${GetTime} "" "L" $1 $2 $3 $4 $5 $6 $7
  StrCpy $R9 "[$3-$2-$1 $5:$6:$7] $R9"
  ${If} $InstallLogBuffer != ""
    StrCpy $InstallLogBuffer "$InstallLogBuffer$\r$\n$R9"
  ${Else}
    StrCpy $InstallLogBuffer "$R9"
  ${EndIf}
  StrLen $0 $InstallLogBuffer
  ${If} $0 > 1000
    StrCpy $InstallLogBuffer $InstallLogBuffer 1000
  ${EndIf}
  ClearErrors
  FileOpen $0 "$TEMP\TeamManager-install.log" w
  IfErrors tm_log_done
  FileWrite $0 "$InstallLogBuffer$\r$\n"
  FileClose $0
  tm_log_done:
  Pop $7
  Pop $6
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Pop $0
  Pop $R9
FunctionEnd

; 统一报错出口：$R7 为用户可见消息（含错误码），$R8 为诊断细节。
Function TMInstallFail
  Push "FAILED: $R7"
  Call TMWriteLog
  Push "DETAIL: $R8"
  Call TMWriteLog
  MessageBox MB_OK|MB_ICONEXCLAMATION "$R7" /SD IDOK
  SetErrorLevel 1
  Quit
FunctionEnd

; 规范化安装目录：去空格、成对引号、末尾反斜杠，并展开为绝对路径。
; 调用前 push 原路径；返回时 pop 规范化后的路径。
Function NormalizeInstallPath
  Exch $R9
  Push $0
  Push $1
  ${If} $R9 != ""
    tm_norm_lead_loop:
      StrCpy $0 $R9 1
      ${If} $0 == '$\"'
        StrCpy $R9 $R9 -1 1
        Goto tm_norm_lead_loop
      ${EndIf}
    tm_norm_trail_loop:
      StrLen $0 $R9
      ${If} $0 <= 3
        Goto tm_norm_trail_done
      ${EndIf}
      IntOp $0 $0 - 1
      StrCpy $1 $R9 1 $0
      ${If} $1 == '\'
      ${OrIf} $1 == '$\"'
        StrCpy $R9 $R9 -1
        Goto tm_norm_trail_loop
      ${EndIf}
    tm_norm_trail_done:
    ${If} $R9 != ""
      GetFullPathName $R9 "$R9"
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
  Exch $R9
FunctionEnd

; 从卸载命令中取出可执行文件路径：支持带引号并可附加参数，也支持未加引号的路径。
; 调用前 push 命令字符串；返回时 pop 路径。
Function ExtractCommandPath
  Exch $R9
  Push $0
  Push $1
  Push $2
  ${If} $R9 != ""
    StrCpy $0 $R9 1
    ${If} $0 == '$\"'
      StrCpy $R9 $R9 -1 1
      StrCpy $2 0
      StrLen $1 $R9
      tm_cmd_quote_loop:
        ${If} $2 >= $1
          Goto tm_cmd_done
        ${EndIf}
        StrCpy $0 $R9 1 $2
        ${If} $0 == '$\"'
          StrCpy $R9 $R9 $2
          Goto tm_cmd_done
        ${EndIf}
        IntOp $2 $2 + 1
        Goto tm_cmd_quote_loop
    ${Else}
      ${IfNot} ${FileExists} "$R9"
        StrCpy $2 0
        StrLen $1 $R9
        tm_cmd_space_loop:
          ${If} $2 >= $1
            Goto tm_cmd_done
          ${EndIf}
          StrCpy $0 $R9 1 $2
          ${If} $0 == ' '
            StrCpy $R9 $R9 $2
            Goto tm_cmd_done
          ${EndIf}
          IntOp $2 $2 + 1
          Goto tm_cmd_space_loop
      ${EndIf}
    ${EndIf}
  ${EndIf}
  tm_cmd_done:
  Pop $2
  Pop $1
  Pop $0
  Exch $R9
FunctionEnd

; 登记一个候选安装目录：规范化、校验主程序存在且版本信息可读。
; 多个不同目录都有效时记录冲突，由 UseExistingInstallation 统一报错。
Function AddInstallCandidate
  Exch $R9
  Push $0
  Push $1
  ${If} $R9 != ""
    Push $R9
    Call NormalizeInstallPath
    Pop $R9
    ${If} $R9 != ""
    ${AndIf} ${FileExists} "$R9\${MAINBINARYNAME}.exe"
      ClearErrors
      GetDLLVersion "$R9\${MAINBINARYNAME}.exe" $0 $1
      ${If} ${Errors}
        StrCpy $InstallIdentityIssue $R9
      ${Else}
        ${If} $InstallCandidateCount = 0
          StrCpy $InstallCandidateDir $R9
          StrCpy $InstallCandidateCount 1
        ${Else}
          ${If} $R9 != $InstallCandidateDir
            ${If} $InstallConflictDir == ""
              StrCpy $InstallConflictDir $R9
            ${EndIf}
            StrCpy $InstallCandidateCount 2
          ${EndIf}
        ${EndIf}
      ${EndIf}
    ${EndIf}
  ${EndIf}
  Pop $1
  Pop $0
  Pop $R9
FunctionEnd

; 迁移旧版 Tauri 模板（产品名作键名）留下的安装登记。
Function MigrateLegacyRegistration
  Push $0
  ReadRegStr $0 SHCTX "${LEGACYMANUPRODUCTKEY}" ""
  Push $0
  Call NormalizeInstallPath
  Pop $0
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
    DeleteRegKey SHCTX "${LEGACYMANUPRODUCTKEY}"
    DeleteRegKey /ifempty SHCTX "${MANUKEY}"
    Push "migrated legacy product key: $INSTDIR"
    Call TMWriteLog
  ${EndIf}
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "InstallLocation"
  Push $0
  Call NormalizeInstallPath
  Pop $0
  ${If} $0 != ""
  ${AndIf} $0 == $INSTDIR
    DeleteRegKey SHCTX "${LEGACYUNINSTKEY}"
    Push "migrated legacy uninstall key: $INSTDIR"
    Call TMWriteLog
  ${EndIf}
  Pop $0
FunctionEnd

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
  StrCpy $InstallLogBuffer ""
  StrCpy $InstallCandidateCount 0
  StrCpy $InstallCandidateDir ""
  StrCpy $InstallConflictDir ""
  StrCpy $InstallIdentityIssue ""
  StrCpy $ExistingInstallDir ""
  StrCpy $OldMainBinaryName ""
  StrCpy $R1 ""
  StrCpy $R2 ""
  StrCpy $R3 ""

  Push "---- ${PRODUCTNAME} ${VERSION} installer start ----"
  Call TMWriteLog

  ; 当前自定义登记：目录偏好、InstallLocation、卸载程序路径。
  ReadRegStr $0 SHCTX "${MANUPRODUCTKEY}" ""
  Push "current: dirpref=[$0]"
  Call TMWriteLog
  Push $0
  Call AddInstallCandidate
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "InstallLocation"
  Push $1
  Call AddInstallCandidate
  ReadRegStr $R2 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $OldMainBinaryName SHCTX "${UNINSTKEY}" "MainBinaryName"
  ReadRegStr $R3 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $R3 != ""
    Push $R3
    Call ExtractCommandPath
    Pop $2
    ${If} $2 != ""
      ${GetParent} "$2" $3
      Push $3
      Call AddInstallCandidate
    ${EndIf}
  ${EndIf}
  Push "current: installlocation=[$1] version=[$R2] uninstallstring=[$R3]"
  Call TMWriteLog

  ; 旧版 Tauri 模板（产品名键名）登记：DisplayVersion/UninstallString 作为回退。
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "DisplayVersion"
  ${If} $R2 == ""
  ${AndIf} $0 != ""
    StrCpy $R2 $0
  ${EndIf}
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "MainBinaryName"
  ${If} $OldMainBinaryName == ""
  ${AndIf} $0 != ""
    StrCpy $OldMainBinaryName $0
  ${EndIf}
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "UninstallString"
  ${If} $R3 == ""
  ${AndIf} $0 != ""
    StrCpy $R3 $0
  ${EndIf}
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "InstallLocation"
  Push $0
  Call AddInstallCandidate
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "UninstallString"
  ${If} $0 != ""
    Push $0
    Call ExtractCommandPath
    Pop $2
    ${If} $2 != ""
      ${GetParent} "$2" $3
      Push $3
      Call AddInstallCandidate
    ${EndIf}
  ${EndIf}
  ReadRegStr $0 SHCTX "${LEGACYMANUPRODUCTKEY}" ""
  Push $0
  Call AddInstallCandidate

  ; 手动指定：命令行 /TM_ORIGINALDIR=<目录> 或环境变量 TM_ORIGINAL_DIR。
  ${GetOptions} $CMDLINE "/TM_ORIGINALDIR=" $0
  ${IfNot} ${Errors}
    Push $0
    Call AddInstallCandidate
  ${Else}
    ReadEnvStr $0 "TM_ORIGINAL_DIR"
    ${If} $0 != ""
      Push $0
      Call AddInstallCandidate
    ${EndIf}
  ${EndIf}

  ; 是否存在卸载登记（当前或历史键）。
  ReadRegStr $0 SHCTX "${UNINSTKEY}" "DisplayVersion"
  ReadRegStr $1 SHCTX "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $2 SHCTX "${UNINSTKEY}" "UninstallString"
  ReadRegStr $3 SHCTX "${UNINSTKEY}" "MainBinaryName"
  StrCpy $4 "$0$1$2$3"
  ReadRegStr $0 SHCTX "${LEGACYUNINSTKEY}" "DisplayVersion"
  ReadRegStr $1 SHCTX "${LEGACYUNINSTKEY}" "InstallLocation"
  ReadRegStr $2 SHCTX "${LEGACYUNINSTKEY}" "UninstallString"
  ReadRegStr $3 SHCTX "${LEGACYUNINSTKEY}" "MainBinaryName"
  StrCpy $4 "$4$0$1$2$3"

  Push "candidates: count=$InstallCandidateCount dir=[$InstallCandidateDir] conflict=[$InstallConflictDir] identity=[$InstallIdentityIssue] registration=[$4]"
  Call TMWriteLog

  ${If} $InstallCandidateCount > 1
    StrCpy $R7 "检测到多个不同的安装目录，无法确认原安装位置（TM-INST-002）。$\r$\n$InstallCandidateDir$\r$\n$InstallConflictDir$\r$\n请先清理失效的安装记录后重试。"
    StrCpy $R8 "conflict: $InstallCandidateDir | $InstallConflictDir"
    Call TMInstallFail
  ${EndIf}

  ${If} $InstallCandidateCount = 0
    ${If} $4 == ""
      ; 没有安装登记：全新安装，或卸载保留用户数据后目录偏好已失效。
      StrCpy $ExistingInstallDir ""
      Return
    ${EndIf}
    ${If} $InstallIdentityIssue != ""
      StrCpy $R7 "无法确认原安装目录中的程序身份（TM-INST-003）：$\r$\n$InstallIdentityIssue$\r$\n请核对安装记录后重试。"
      StrCpy $R8 "identity issue: $InstallIdentityIssue"
      Call TMInstallFail
    ${EndIf}
    StrCpy $R7 "无法确认原安装位置（TM-INST-001）。已检查当前与历史安装登记，请核对 ${PRODUCTNAME} 的安装记录后重试。"
    StrCpy $R8 "no candidate; registration='$4'"
    Call TMInstallFail
  ${EndIf}

  StrCpy $ExistingInstallDir $InstallCandidateDir
  ${If} $OldMainBinaryName == ""
    StrCpy $OldMainBinaryName "${MAINBINARYNAME}.exe"
  ${EndIf}

  ; 旧登记缺少 DisplayVersion 时不比较版本号，仍由可执行文件版本校验防止降级。
  ${If} $R2 != ""
    ; The plugin orders malformed text below every valid version.
    nsis_tauri_utils::SemverCompare "0.0.0-0" $R2
    Pop $R0
    ${If} $R0 = 1
      StrCpy $R7 "无法识别已安装的版本（TM-INST-006），请核对安装记录后重试。"
      StrCpy $R8 "malformed DisplayVersion: $R2"
      Call TMInstallFail
    ${EndIf}
    nsis_tauri_utils::SemverCompare "${VERSION}" $R2
    Pop $R0
    ${If} $R0 != 0
    ${AndIf} $R0 != 1
      StrCpy $R7 "已安装较新版本或无法识别现有版本（TM-INST-007），请使用相同或更新的安装包。"
      StrCpy $R8 "installed $R2, installer ${VERSION}"
      Call TMInstallFail
    ${EndIf}
  ${EndIf}

  ; A previous upgrade can replace the program even if writing DisplayVersion fails.
  ClearErrors
  GetDLLVersion "$ExistingInstallDir\${MAINBINARYNAME}.exe" $4 $5
  IfErrors tm_exe_version_unreadable
  IntOp $6 $4 >> 16
  IntOp $6 $6 & 65535
  IntOp $7 $4 & 65535
  IntOp $8 $5 >> 16
  IntOp $8 $8 & 65535
  IntOp $9 $5 & 65535
  ${VersionCompare} "${VERSIONWITHBUILD}" "$6.$7.$8.$9" $R0
  ${If} $R0 = 2
    StrCpy $R7 "现有程序版本较新，已拒绝降级（TM-INST-007）。请使用相同或更新的安装包。"
    StrCpy $R8 "installed exe $6.$7.$8.$9 > ${VERSIONWITHBUILD}"
    Call TMInstallFail
  ${EndIf}
  Push "resolved: $ExistingInstallDir"
  Call TMWriteLog
  StrCpy $INSTDIR $ExistingInstallDir
  Return
  tm_exe_version_unreadable:
    StrCpy $R7 "无法读取现有程序的版本信息（TM-INST-006）：$\r$\n$ExistingInstallDir\${MAINBINARYNAME}.exe$\r$\n请核对安装记录后重试。"
    StrCpy $R8 "GetDLLVersion failed: $ExistingInstallDir\${MAINBINARYNAME}.exe"
    Call TMInstallFail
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
    Push "replace main binary failed: $INSTDIR"
    Call TMWriteLog
    MessageBox MB_OK|MB_ICONEXCLAMATION "无法写入 ${PRODUCTNAME}（TM-INST-009）。请先关闭正在运行的程序，检查安装目录后重试。" /SD IDOK
    SetErrorLevel 1
    Quit
FunctionEnd
!macroend

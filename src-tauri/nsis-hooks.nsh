; 安装前清理已知旧版：Electron OKPlay 1.0.0 和便携 OKPlay-Go 1.0.0。
; 只认这两个固定路径，不扫描、不删除其它目录。
!macro NSIS_HOOK_PREINSTALL
  ; Electron 旧版还在跑时卸载器会失败或弹窗，先结束它。
  ExecWait 'taskkill /IM OKPlay.exe /F'
  ${If} ${FileExists} "$LOCALAPPDATA\Programs\OKPlay\Uninstall OKPlay.exe"
    ExecWait '"$LOCALAPPDATA\Programs\OKPlay\Uninstall OKPlay.exe" /S /currentuser'
  ${EndIf}
  ${If} ${FileExists} "$LOCALAPPDATA\Programs\OKPlay-Go\okplay-tauri.exe"
    RMDir /r "$LOCALAPPDATA\Programs\OKPlay-Go"
  ${EndIf}
!macroend

; 静默更新安装完成后自动启动新版。
; 旧客户端更新器只传 /S；NSIS 默认只在 GUI 安装页给“运行”勾选，静默模式不会启动。
!macro NSIS_HOOK_POSTINSTALL
  ${If} ${Silent}
    nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
  ${EndIf}

  ; 旧版手工快捷方式叫 okplay-go.lnk，指向旧的 OKPlay-Go 安装目录。
  ; 只迁移这个已知名字，不动用户其它快捷方式。
  ${If} ${FileExists} "$DESKTOP\okplay-go.lnk"
    CreateShortcut "$DESKTOP\okplay-go.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
  ${EndIf}
  ${If} ${FileExists} "$SMPROGRAMS\okplay-go.lnk"
    CreateShortcut "$SMPROGRAMS\okplay-go.lnk" "$INSTDIR\${MAINBINARYNAME}.exe" "" "$INSTDIR\${MAINBINARYNAME}.exe" 0
  ${EndIf}
!macroend

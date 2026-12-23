; “浏览”用 InstallDir 的末段补全目标目录。不要加末尾反斜杠。
; electron-builder 仍按安装模式、已有安装和 /D 参数设置实际的 $INSTDIR。
!ifndef BUILD_UNINSTALLER
  InstallDir "$LOCALAPPDATA\Programs\${APP_FILENAME}"
!endif

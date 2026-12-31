; Loaded after electron-builder defines installApplicationFiles, before its first use.
; Manual updates do not consume a cached installer. Leave the shared copyFile
; macro alone: upgrades still need it to run the old uninstaller safely.
!ifdef APP_PACKAGE_URL | APP_BUILD_DIR | APP_32 | APP_ARM64
  !error "Manual setup requires only an embedded x64 package."
!endif
!ifndef APP_64
  !error "Missing embedded x64 package."
!endif
!macroundef installApplicationFiles
!macro installApplicationFiles
  !insertmacro extractEmbeddedAppPackage
  File "/oname=${UNINSTALL_FILENAME}" "${UNINSTALLER_OUT_FILE}"
!macroend

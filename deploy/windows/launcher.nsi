; EasyCompta.exe : lanceur sans fenêtre (raccourcis du bureau, du menu Démarrer et du
; démarrage de Windows). Il lance node.exe + src/launcher.js avec les mêmes options.
Unicode true
!include FileFunc.nsh

Name "EasyCompta"
OutFile "${STAGING}\EasyCompta.exe"
Icon "assets\easycompta.ico"
RequestExecutionLevel user
SilentInstall silent
SetCompressor /SOLID lzma

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "EasyCompta"
VIAddVersionKey "FileDescription" "EasyCompta"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "EasyCompta"

Section
  ${GetParameters} $0
  nsExec::Exec '"$EXEDIR\node\node.exe" "$EXEDIR\app\src\launcher.js" $0'
  Pop $1
SectionEnd

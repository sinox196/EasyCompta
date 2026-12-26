; MiseAJour.exe : mise à jour lancée depuis EasyCompta (src/update.js), sans fenêtre.
; Copié dans un dossier temporaire à côté de EasyCompta-Setup.exe (déjà vérifié) : il lance
; l'installateur en administrateur (Windows demande l'autorisation), attend la fin, écrit
; resultat.txt (« refus » ou « fini »), puis redémarre EasyCompta sous le compte de la personne.
Unicode true

Name "EasyCompta"
OutFile "${STAGING}\MiseAJour.exe"
Icon "assets\easycompta.ico"
RequestExecutionLevel user
SilentInstall silent
SetCompressor /SOLID lzma

VIProductVersion "${VERSION}.0"
VIAddVersionKey "ProductName" "EasyCompta"
VIAddVersionKey "FileDescription" "Mise à jour d'EasyCompta"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "ProductVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "EasyCompta"

Section
  SetRegView 64
  ReadRegStr $R0 HKLM "Software\EasyCompta" "InstallDir"
  StrCpy $R1 "fini"
  ClearErrors
  ExecShellWait "runas" "$EXEDIR\EasyCompta-Setup.exe" "/S"
  IfErrors 0 +2
    StrCpy $R1 "refus"
  FileOpen $0 "$EXEDIR\resultat.txt" w
  FileWrite $0 "$R1"
  FileClose $0
  ; Déjà ouvert (autorisation refusée) : le lanceur ne fait rien de plus.
  SetOutPath "$R0"
  Exec '"$R0\EasyCompta.exe" --arriere-plan'
SectionEnd

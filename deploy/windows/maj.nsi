; MiseAJour.exe : mise à jour lancée depuis EasyCompta (src/update.js), sans fenêtre.
;
; 1. Sous le compte de la personne (copié dans un dossier temporaire, à côté de l'installateur
;    déjà vérifié) : demande à la tâche Windows « EasyCompta Mise a jour » d'installer, attend
;    la fin, puis redémarre EasyCompta. Tâche absente ou muette : installation avec
;    l'autorisation Windows (« Oui »), signalée à EasyCompta par oui.txt.
; 2. Avec /TACHE (compte système, depuis Program Files) : update-check.js copie l'installateur
;    dans un dossier protégé et vérifie la signature de l'éditeur, puis il est lancé.
Unicode true
!include LogicLib.nsh
!include FileFunc.nsh

!define TASK "EasyCompta Mise a jour"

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

Var App
Var Id
Var Result

; Contenu d'un petit fichier texte (vide s'il n'existe pas).
!macro ReadText FILE VAR
  StrCpy ${VAR} ""
  ClearErrors
  FileOpen $9 "${FILE}" r
  ${IfNot} ${Errors}
    FileRead $9 ${VAR}
    FileClose $9
  ${EndIf}
  ClearErrors
!macroend
!macro WriteText FILE TEXT
  FileOpen $9 "${FILE}" w
  FileWrite $9 "${TEXT}"
  FileClose $9
!macroend

Function Task
  nsExec::Exec '"$EXEDIR\node\node.exe" "$EXEDIR\app\src\update-check.js"'
  Pop $0
  ${If} $0 == "0"
    !insertmacro ReadText "$EXEDIR\maj\id.txt" $Id
    ExecWait '"$EXEDIR\maj\EasyCompta-Setup.exe" /S'
    Delete "$EXEDIR\maj\EasyCompta-Setup.exe"
    !insertmacro WriteText "$EXEDIR\maj\$Id.txt" "fini"
  ${EndIf}
FunctionEnd

; $Result = « fini » si la tâche a installé ; vide s'il faut passer par l'autorisation Windows.
Function AskTask
  StrCpy $Result ""
  nsExec::Exec '"$SYSDIR\schtasks.exe" /run /tn "${TASK}"'
  Pop $0
  ${If} $0 != "0"
    Return
  ${EndIf}
  ; La tâche a 30 secondes pour répondre, puis 15 minutes pour installer.
  StrCpy $1 0
  ${Do}
    !insertmacro ReadText "$App\maj\$Id.txt" $2
    ${If} $2 == "fini"
      StrCpy $Result "fini"
      Return
    ${ElseIf} $2 == "refus"
      Return
    ${ElseIf} $2 == ""
    ${AndIf} $1 >= 60
      Return
    ${EndIf}
    IntOp $1 $1 + 1
    Sleep 500
  ${LoopUntil} $1 > 1800
  StrCpy $Result "fini"
FunctionEnd

Section
  SetRegView 64
  ${GetParameters} $0
  ${If} $0 == "/TACHE"
    Call Task
    Quit
  ${EndIf}

  ReadRegStr $App HKLM "Software\EasyCompta" "InstallDir"
  !insertmacro ReadText "$EXEDIR\id.txt" $Id
  ${If} $Id != ""
    Call AskTask
  ${EndIf}
  ${If} $Result == ""
    ; Demande retirée : une tâche en retard n'installera pas en même temps.
    ReadRegStr $0 HKLM "Software\EasyCompta" "DataDir"
    Delete "$0\mise-a-jour\demande.txt"
    !insertmacro WriteText "$EXEDIR\oui.txt" "oui"
    StrCpy $Result "fini"
    ClearErrors
    ExecShellWait "runas" "$EXEDIR\EasyCompta-Setup.exe" "/S"
    ${If} ${Errors}
      StrCpy $Result "refus"
    ${EndIf}
  ${EndIf}
  !insertmacro WriteText "$EXEDIR\resultat.txt" "$Result"
  ; Déjà ouvert (autorisation refusée) : le lanceur ne fait rien de plus.
  SetOutPath "$App"
  Exec '"$App\EasyCompta.exe" --arriere-plan'
SectionEnd

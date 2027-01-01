; Installateur Windows d'EasyCompta (version installée au cabinet).
; Construit par deploy/windows/build.sh (NSIS) : rien d'autre à installer sur le PC
; (Node.js et la base de données sont inclus).
Unicode true
!include MUI2.nsh
!include nsDialogs.nsh
!include LogicLib.nsh
!include FileFunc.nsh
!include WordFunc.nsh
!include x64.nsh

!define APP "EasyCompta"
!define REGKEY "Software\EasyCompta"
!define TASK "EasyCompta Mise a jour"
!define UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\EasyCompta"

Name "${APP}"
OutFile "${OUTFILE}"
InstallDir "$PROGRAMFILES64\EasyCompta"
InstallDirRegKey HKLM "${REGKEY}" "InstallDir"
RequestExecutionLevel admin
SetCompressor /SOLID lzma
BrandingText "EasyCompta ${VERSION}"
ShowInstDetails nevershow

VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=1036 "ProductName" "EasyCompta"
VIAddVersionKey /LANG=1036 "FileDescription" "Installation d'EasyCompta"
VIAddVersionKey /LANG=1036 "FileVersion" "${VERSION}"
VIAddVersionKey /LANG=1036 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=1036 "LegalCopyright" "EasyCompta"

!define MUI_ICON "assets\easycompta.ico"
!define MUI_UNICON "assets\easycompta.ico"
!define MUI_HEADERIMAGE
!define MUI_HEADERIMAGE_RIGHT
!define MUI_HEADERIMAGE_BITMAP "assets\header.bmp"
!define MUI_WELCOMEFINISHPAGE_BITMAP "assets\welcome.bmp"
!define MUI_UNWELCOMEFINISHPAGE_BITMAP "assets\welcome.bmp"
!define MUI_ABORTWARNING

Var DataDir
Var BackupDir
Var LicenceKey
Var Updating
Var Port
Var hBackup
Var hKey
Var PcName

!define MUI_WELCOMEPAGE_TITLE "Bienvenue dans l'installation d'EasyCompta"
!define MUI_WELCOMEPAGE_TEXT "EasyCompta va être installé sur cet ordinateur : la comptabilité de vos dossiers reste chez vous, dans le dossier de votre choix.$\r$\n$\r$\nGardez à portée de main la clé de licence reçue de l'éditeur (elle commence par EC1.). Une connexion internet est nécessaire pour l'activer.$\r$\n$\r$\nCliquez sur Suivant pour continuer."
!insertmacro MUI_PAGE_WELCOME
!define MUI_PAGE_HEADER_TEXT "Dossier d'installation"
!define MUI_PAGE_HEADER_SUBTEXT "Où installer le programme EasyCompta ?"
!define MUI_DIRECTORYPAGE_TEXT_TOP "Le programme EasyCompta sera installé dans ce dossier. Vos dossiers clients seront rangés à part (étape suivante)."
!insertmacro MUI_PAGE_DIRECTORY
Page custom DataPage DataPageLeave
Page custom LicencePage LicencePageLeave
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "EasyCompta est installé"
!define MUI_FINISHPAGE_TEXT "EasyCompta démarre automatiquement avec Windows. Ouvrez-le avec l'icône EasyCompta du bureau.$\r$\n$\r$\nLes autres ordinateurs du cabinet y accèdent avec l'adresse http://$PcName:$Port"
!define MUI_FINISHPAGE_RUN
!define MUI_FINISHPAGE_RUN_TEXT "Ouvrir EasyCompta maintenant"
!define MUI_FINISHPAGE_RUN_FUNCTION OpenApp
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "French"

; --- Démarrage ---------------------------------------------------------------------

Function .onInit
  ${IfNot} ${RunningX64}
    MessageBox MB_ICONSTOP "EasyCompta demande Windows 64 bits."
    Abort
  ${EndIf}
  SetRegView 64
  StrCpy $Updating "0"
  StrCpy $Port "8080"
  ReadRegStr $PcName HKLM "SYSTEM\CurrentControlSet\Control\ComputerName\ActiveComputerName" "ComputerName"
  ReadRegStr $DataDir HKLM "${REGKEY}" "DataDir"
  ReadRegStr $BackupDir HKLM "${REGKEY}" "BackupDir"
  ReadRegStr $0 HKLM "${REGKEY}" "Port"
  ${If} $0 != ""
    StrCpy $Port $0
  ${EndIf}
  !ifdef SYNC_PILOT
    MessageBox MB_YESNO|MB_DEFBUTTON2|MB_ICONEXCLAMATION "EasyCompta Local Sync — version pilote.$\r$\nUtilisez un poste de test et des données fictives. Une installation existante sur ce PC sera mise à jour.$\r$\n$\r$\nContinuer ?" IDYES +2
    Abort
  !endif
  ${If} $DataDir != ""
    StrCpy $Updating "1"
  ${Else}
    StrCpy $DataDir "C:\EasyCompta\Donnees"
  ${EndIf}
  ${If} $BackupDir == ""
    StrCpy $BackupDir "C:\EasyCompta\Sauvegardes"
  ${EndIf}
FunctionEnd

; --- Page « Dossier de vos clients » ---------------------------------------------------
; Un seul dossier à choisir : celui des clients et des sauvegardes. La base de travail reste sur
; ce PC (C:\EasyCompta\Donnees) : sur une clé USB ou un dossier synchronisé, elle s'abîmerait.

Function DataPage
  !insertmacro MUI_HEADER_TEXT "Dossier de vos clients" "Où ranger la comptabilité de vos clients ?"
  nsDialogs::Create 1018
  Pop $0
  ${NSD_CreateLabel} 0 0 100% 42u "EasyCompta y crée un dossier par client (balance, grand livre, écritures, états financiers, déclarations et documents) et le tient à jour tout seul à chaque modification. La sauvegarde complète de chaque jour y est aussi."
  Pop $0
  ${NSD_CreateText} 0 48u 76% 13u "$BackupDir"
  Pop $hBackup
  ${NSD_CreateButton} 78% 47u 22% 15u "Parcourir…"
  Pop $0
  ${NSD_OnClick} $0 BrowseBackup
  ${NSD_CreateLabel} 0 72u 100% 26u "De préférence un disque externe, une clé USB ou un dossier synchronisé (OneDrive, Google Drive…) : vos dossiers sont à l'abri si ce PC tombe en panne."
  Pop $0
  ${If} $Updating == "1"
    ${NSD_CreateLabel} 0 108u 100% 20u "Mise à jour : vos données actuelles sont gardées."
    Pop $0
  ${EndIf}
  nsDialogs::Show
FunctionEnd

Function BrowseBackup
  ${NSD_GetText} $hBackup $0
  nsDialogs::SelectFolderDialog "Dossier de vos clients" "$0"
  Pop $0
  ${If} $0 != "error"
    ${NSD_SetText} $hBackup "$0"
  ${EndIf}
FunctionEnd

Function DataPageLeave
  ${NSD_GetText} $hBackup $BackupDir
  ${If} $BackupDir == ""
    MessageBox MB_ICONEXCLAMATION "Choisissez le dossier de vos clients."
    Abort
  ${EndIf}
  ${If} $BackupDir == $DataDir
    MessageBox MB_ICONEXCLAMATION "Ce dossier est réservé au fonctionnement d'EasyCompta. Choisissez-en un autre."
    Abort
  ${EndIf}
  CreateDirectory "$DataDir"
  CreateDirectory "$BackupDir"
  ${IfNot} ${FileExists} "$DataDir\*.*"
    MessageBox MB_ICONEXCLAMATION "Impossible de créer le dossier : $DataDir"
    Abort
  ${EndIf}
  ${IfNot} ${FileExists} "$BackupDir\*.*"
    MessageBox MB_ICONEXCLAMATION "Impossible de créer le dossier : $BackupDir"
    Abort
  ${EndIf}
FunctionEnd

; --- Page « Licence » -------------------------------------------------------------------

Function LicencePage
  !insertmacro MUI_HEADER_TEXT "Clé de licence" "Activation d'EasyCompta sur cet ordinateur"
  nsDialogs::Create 1018
  Pop $0
  ${If} $Updating == "1"
    ${NSD_CreateLabel} 0 0 100% 36u "Mise à jour : la licence déjà activée sur cet ordinateur est gardée. Laissez le champ vide, ou collez une nouvelle clé reçue de l'éditeur."
  ${Else}
    ${NSD_CreateLabel} 0 0 100% 36u "Collez la clé de licence reçue de l'éditeur (elle commence par EC1.), ou ouvrez le fichier licence. Attention : une clé ne s'active qu'une seule fois, sur un seul ordinateur."
  ${EndIf}
  Pop $0
  ${NSD_CreateText} 0 40u 100% 13u "$LicenceKey"
  Pop $hKey
  ${NSD_CreateButton} 0 58u 45% 15u "Ouvrir le fichier licence…"
  Pop $0
  ${NSD_OnClick} $0 BrowseLicence
  ${NSD_CreateLabel} 0 84u 100% 30u "La clé est vérifiée auprès de l'éditeur (connexion internet nécessaire). Elle sert ensuite à la lecture IA des documents et au scan par téléphone."
  Pop $0
  nsDialogs::Show
FunctionEnd

; Fichier licence .txt : la ligne qui commence par EC1.
Function BrowseLicence
  nsDialogs::SelectFileDialog open "" "Fichier licence (*.txt)|*.txt|Tous les fichiers|*.*"
  Pop $0
  ${If} $0 == ""
  ${OrIf} $0 == "error"
    Return
  ${EndIf}
  FileOpen $1 "$0" r
  ${If} $1 == ""
    Return
  ${EndIf}
  loop:
    FileRead $1 $2
    IfErrors done
    StrCpy $3 $2 4
    ${If} $3 == "EC1."
      ${WordReplace} "$2" "$\r" "" "+" $2
      ${WordReplace} "$2" "$\n" "" "+" $2
      ${NSD_SetText} $hKey "$2"
      Goto done
    ${EndIf}
    Goto loop
  done:
  FileClose $1
FunctionEnd

Function LicencePageLeave
  ${NSD_GetText} $hKey $LicenceKey
  ${If} $LicenceKey == ""
    ${If} $Updating == "1"
      Return
    ${EndIf}
    MessageBox MB_ICONEXCLAMATION "Collez la clé de licence reçue de l'éditeur."
    Abort
  ${EndIf}
  ; Activation : Node.js et le petit programme d'activation sont copiés à part le temps de
  ; la vérification (les fichiers d'EasyCompta ne sont pas encore installés).
  InitPluginsDir
  SetOutPath "$PLUGINSDIR\activation"
  File "${STAGING}\node\node.exe"
  File "${STAGING}\app\src\machine.js"
  File "${STAGING}\app\src\activate-cli.js"
  File "activation\package.json"
  FileOpen $0 "$PLUGINSDIR\activation\cle.txt" w
  FileWrite $0 "$LicenceKey"
  FileClose $0
  Banner::show /set 76 "Vérification de la licence…" "Connexion au serveur de l'éditeur"
  nsExec::Exec '"$PLUGINSDIR\activation\node.exe" "$PLUGINSDIR\activation\activate-cli.js" "@$PLUGINSDIR\activation\cle.txt" "${CLOUD_URL}"'
  Pop $0
  Banner::destroy
  Delete "$PLUGINSDIR\activation\cle.txt"
  ${Switch} $0
    ${Case} "0"
      Return
    ${Case} "2"
      MessageBox MB_ICONSTOP "Cette clé de licence a déjà été activée sur un autre ordinateur.$\r$\n$\r$\nUne clé ne s'active qu'une seule fois. Pour changer d'ordinateur, contactez l'éditeur."
      ${Break}
    ${Case} "3"
      MessageBox MB_ICONEXCLAMATION "Pas de connexion au serveur de l'éditeur.$\r$\n$\r$\nVérifiez la connexion internet de cet ordinateur, puis cliquez à nouveau sur Suivant."
      ${Break}
    ${Case} "5"
      MessageBox MB_ICONEXCLAMATION "Clé illisible : copiez la clé complète (elle commence par EC1.)."
      ${Break}
    ${Default}
      MessageBox MB_ICONSTOP "Clé de licence refusée par l'éditeur (clé incorrecte, expirée ou suspendue).$\r$\n$\r$\nVérifiez la clé ou contactez l'éditeur."
  ${EndSwitch}
  Abort
FunctionEnd

; --- Installation ------------------------------------------------------------------------

Section "EasyCompta" SecMain
  SetRegView 64
  SetShellVarContext all

  ; Mise à jour : EasyCompta arrêté proprement avant de remplacer les fichiers.
  ${If} ${FileExists} "$INSTDIR\app\src\launcher.js"
    DetailPrint "Arrêt d'EasyCompta…"
    nsExec::Exec '"$INSTDIR\node\node.exe" "$INSTDIR\app\src\launcher.js" --arret'
    Pop $0
    ; Versions 1.0.31 et avant : un second EasyCompta pouvait rester ouvert en arrière-plan et
    ; garder la base ouverte. (Win32_Process : visible aussi depuis cet installateur 32 bits.)
    nsExec::Exec "powershell.exe -NoProfile -Command $\"Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq '$INSTDIR\node\node.exe' } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force }$\""
    Pop $0
    Sleep 2000
    RMDir /r "$INSTDIR\app"
  ${EndIf}

  DetailPrint "Copie des fichiers…"
  SetOutPath "$INSTDIR"
  File "${STAGING}\EasyCompta.exe"
  ; Mise à jour en arrière-plan : MiseAJour.exe attend la fin de cette installation ; un
  ; programme ouvert ne peut pas être remplacé, mais il peut être renommé.
  Delete "$INSTDIR\MiseAJour.old"
  Rename "$INSTDIR\MiseAJour.exe" "$INSTDIR\MiseAJour.old"
  File "${STAGING}\MiseAJour.exe"
  Delete "$INSTDIR\MiseAJour.old"
  File "assets\easycompta.ico"
  SetOutPath "$INSTDIR\node"
  File "${STAGING}\node\node.exe"
  SetOutPath "$INSTDIR\app"
  File /r "${STAGING}\app\*.*"

  ; Configuration lue par le lanceur.
  ${WordReplace} "$DataDir" "\" "\\" "+" $1
  ${WordReplace} "$BackupDir" "\" "\\" "+" $2
  FileOpen $0 "$INSTDIR\config.json" w
  FileWrite $0 '{"dataDir":"$1","backupDir":"$2","port":$Port,"cloudUrl":"${CLOUD_URL}"}'
  FileClose $0

  ; Dossiers des données et des sauvegardes : utilisables par les comptes Windows du PC.
  ; Mise à jour depuis EasyCompta (/S) : déjà fait à l'installation, on n'y touche pas.
  ${If} $Updating == "0"
  ${OrIfNot} ${Silent}
    CreateDirectory "$DataDir"
    CreateDirectory "$BackupDir"
    nsExec::Exec 'icacls "$DataDir" /grant *S-1-5-32-545:(OI)(CI)M /T /Q'
    Pop $0
    nsExec::Exec 'icacls "$BackupDir" /grant *S-1-5-32-545:(OI)(CI)M /Q'
    Pop $0
  ${EndIf}

  ; Clé activée par la page Licence : reprise par EasyCompta au premier démarrage.
  ${If} $LicenceKey != ""
    FileOpen $0 "$DataDir\licence.txt" w
    FileWrite $0 "$LicenceKey"
    FileClose $0
  ${EndIf}

  ; Raccourcis : bureau, menu Démarrer, démarrage automatique avec Windows.
  CreateShortcut "$DESKTOP\EasyCompta.lnk" "$INSTDIR\EasyCompta.exe" "" "$INSTDIR\easycompta.ico"
  CreateDirectory "$SMPROGRAMS\EasyCompta"
  CreateShortcut "$SMPROGRAMS\EasyCompta\EasyCompta.lnk" "$INSTDIR\EasyCompta.exe" "" "$INSTDIR\easycompta.ico"
  CreateShortcut "$SMPROGRAMS\EasyCompta\Arrêter EasyCompta.lnk" "$INSTDIR\EasyCompta.exe" "--arret" "$INSTDIR\easycompta.ico"
  CreateShortcut "$SMPROGRAMS\EasyCompta\Mot de passe administrateur oublié.lnk" "$INSTDIR\EasyCompta.exe" "--recuperation" "$INSTDIR\easycompta.ico"
  CreateShortcut "$SMPROGRAMS\EasyCompta\Désinstaller EasyCompta.lnk" "$INSTDIR\Desinstaller.exe"
  CreateShortcut "$SMSTARTUP\EasyCompta.lnk" "$INSTDIR\EasyCompta.exe" "--arriere-plan" "$INSTDIR\easycompta.ico"

  ; Pare-feu : les autres postes du cabinet (réseau privé) accèdent à EasyCompta.
  nsExec::Exec 'netsh advfirewall firewall delete rule name="EasyCompta Local Sync"'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall delete rule name="EasyCompta"'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall add rule name="EasyCompta" dir=in action=allow protocol=TCP localport=$Port profile=private,domain'
  Pop $0

  ; Local Sync ne démarre que sur demande, sur le sous-réseau privé du cabinet.
  nsExec::Exec 'netsh advfirewall firewall add rule name="EasyCompta Local Sync" dir=in action=allow program="$INSTDIR\node\node.exe" protocol=TCP localport=47832 remoteip=LocalSubnet profile=private,domain'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall add rule name="EasyCompta Local Sync" dir=in action=allow program="$INSTDIR\node\node.exe" protocol=UDP localport=47832 remoteip=LocalSubnet profile=private,domain'
  Pop $0
  Call RegisterTask

  WriteRegStr HKLM "${REGKEY}" "InstallDir" "$INSTDIR"
  WriteRegStr HKLM "${REGKEY}" "DataDir" "$DataDir"
  WriteRegStr HKLM "${REGKEY}" "BackupDir" "$BackupDir"
  WriteRegStr HKLM "${REGKEY}" "Port" "$Port"
  WriteRegStr HKLM "${REGKEY}" "Version" "${VERSION}"
  WriteUninstaller "$INSTDIR\Desinstaller.exe"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayName" "EasyCompta"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKLM "${UNINSTKEY}" "Publisher" "EasyCompta"
  WriteRegStr HKLM "${UNINSTKEY}" "DisplayIcon" "$INSTDIR\easycompta.ico"
  WriteRegStr HKLM "${UNINSTKEY}" "UninstallString" '"$INSTDIR\Desinstaller.exe"'
  WriteRegDWORD HKLM "${UNINSTKEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINSTKEY}" "NoRepair" 1
  ${GetSize} "$INSTDIR" "/S=0K" $0 $1 $2
  WriteRegDWORD HKLM "${UNINSTKEY}" "EstimatedSize" $0
SectionEnd

; Tâche Windows « EasyCompta Mise a jour » : les versions suivantes s'installent en arrière-plan,
; sans autorisation à donner. Elle ne lance que l'installateur signé par l'éditeur
; (update-check.js), et seulement si le programme est dans Program Files, que les comptes
; ordinaires ne peuvent pas modifier. maj\auto.txt dit à EasyCompta que la tâche est prête.
Function RegisterTask
  StrLen $0 "$PROGRAMFILES64\"
  StrCpy $1 "$INSTDIR" $0
  ${If} $1 != "$PROGRAMFILES64\"
    Return
  ${EndIf}
  ; Déjà en place : c'est peut-être elle qui fait cette installation, on ne la remplace pas.
  nsExec::Exec '"$SYSDIR\schtasks.exe" /query /tn "${TASK}"'
  Pop $0
  ${If} $0 == "0"
  ${AndIf} ${FileExists} "$INSTDIR\maj\auto.txt"
    Return
  ${EndIf}
  CreateDirectory "$INSTDIR\maj"
  Delete "$INSTDIR\maj\auto.txt"
  InitPluginsDir
  FileOpen $0 "$PLUGINSDIR\tache.xml" w
  FileWrite $0 '<?xml version="1.0"?><Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">'
  FileWrite $0 '<RegistrationInfo><Description>Installe les nouvelles versions signees par EasyCompta</Description></RegistrationInfo>'
  FileWrite $0 '<Principals><Principal id="Author"><UserId>S-1-5-18</UserId><RunLevel>HighestAvailable</RunLevel></Principal></Principals>'
  FileWrite $0 '<Settings><MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>'
  FileWrite $0 '<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries><AllowStartOnDemand>true</AllowStartOnDemand><ExecutionTimeLimit>PT30M</ExecutionTimeLimit></Settings>'
  FileWrite $0 '<Actions Context="Author"><Exec><Command>$INSTDIR\MiseAJour.exe</Command><Arguments>/TACHE</Arguments></Exec></Actions></Task>'
  FileClose $0
  nsExec::Exec '"$SYSDIR\schtasks.exe" /create /f /tn "${TASK}" /xml "$PLUGINSDIR\tache.xml"'
  Pop $0
  ${If} $0 != "0"
    Return
  ${EndIf}
  ; Les comptes du PC peuvent la démarrer, pas la modifier.
  nsExec::Exec "$SYSDIR\WindowsPowerShell\v1.0\powershell.exe -NoProfile -Command $\"$$ErrorActionPreference='Stop'; $$s=New-Object -ComObject Schedule.Service; $$s.Connect(); $$s.GetFolder('\').GetTask('${TASK}').SetSecurityDescriptor('D:(A;;FA;;;BA)(A;;FA;;;SY)(A;;GRGX;;;BU)',0)$\""
  Pop $0
  ${If} $0 == "0"
    FileOpen $0 "$INSTDIR\maj\auto.txt" w
    FileWrite $0 "oui"
    FileClose $0
  ${EndIf}
FunctionEnd

; Ouverture sous le compte de la personne (pas en administrateur).
Function OpenApp
  Exec '"$WINDIR\explorer.exe" "$INSTDIR\EasyCompta.exe"'
FunctionEnd

; --- Désinstallation ---------------------------------------------------------------------

Section "Uninstall"
  SetRegView 64
  SetShellVarContext all
  ReadRegStr $DataDir HKLM "${REGKEY}" "DataDir"
  nsExec::Exec '"$INSTDIR\node\node.exe" "$INSTDIR\app\src\launcher.js" --arret'
  Pop $0
  Delete "$DESKTOP\EasyCompta.lnk"
  Delete "$SMSTARTUP\EasyCompta.lnk"
  RMDir /r "$SMPROGRAMS\EasyCompta"
  nsExec::Exec 'netsh advfirewall firewall delete rule name="EasyCompta Local Sync"'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall delete rule name="EasyCompta"'
  Pop $0
  RMDir /r "$INSTDIR\app"
  RMDir /r "$INSTDIR\node"
  RMDir /r "$INSTDIR\maj"
  Delete "$INSTDIR\EasyCompta.exe"
  Delete "$INSTDIR\MiseAJour.exe"
  Delete "$INSTDIR\MiseAJour.old"
  nsExec::Exec '"$SYSDIR\schtasks.exe" /delete /f /tn "${TASK}"'
  Pop $0
  Delete "$INSTDIR\easycompta.ico"
  Delete "$INSTDIR\config.json"
  Delete "$INSTDIR\Desinstaller.exe"
  RMDir "$INSTDIR"
  DeleteRegKey HKLM "${UNINSTKEY}"
  ${If} $DataDir != ""
  ${AndIf} ${FileExists} "$DataDir\*.*"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Supprimer aussi la comptabilité (dossier $DataDir) ?$\r$\n$\r$\nChoisissez Non pour la garder (réinstallation, changement de version). Les sauvegardes ne sont jamais supprimées." IDYES delData
    Goto keepData
    delData:
      RMDir /r "$DataDir"
      DeleteRegKey HKLM "${REGKEY}"
    keepData:
  ${EndIf}
SectionEnd

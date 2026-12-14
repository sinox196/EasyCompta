# Installation (ou mise à jour) d'EasyCompta au cabinet — Windows.
# Prérequis : Docker Desktop. Les données sont gardées d'une version à l'autre.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
Write-Host '== EasyCompta : installation au cabinet ==' -ForegroundColor Cyan

function Stop-WithMessage($msg) { Write-Host $msg -ForegroundColor Yellow; Read-Host 'Appuyez sur Entrée pour fermer'; exit 1 }

if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Start-Process 'https://www.docker.com/products/docker-desktop/'
  Stop-WithMessage "Docker Desktop n'est pas installé. Installez-le (page ouverte dans le navigateur), redémarrez l'ordinateur, puis relancez l'installation."
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Stop-WithMessage "Docker Desktop n'est pas démarré. Lancez-le, attendez qu'il soit prêt (baleine verte), puis relancez l'installation." }

function New-Secret($n) {
  $chars = [char[]]'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  $bytes = New-Object byte[] $n
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
}
if (-not (Test-Path .env)) {
  $cfg = Get-Content env.exemple -Encoding UTF8
  $cfg = $cfg -replace '^DB_PASSWORD=.*', ('DB_PASSWORD=' + (New-Secret 32))
  $cfg = $cfg -replace '^JWT_SECRET=.*', ('JWT_SECRET=' + (New-Secret 48))
  [System.IO.File]::WriteAllLines((Join-Path $PSScriptRoot '.env'), $cfg)
  Write-Host 'Configuration créée (.env).'
} else {
  Write-Host 'Configuration existante gardée (.env) : mise à jour.'
}
New-Item -ItemType Directory -Force -Path sauvegardes | Out-Null

docker compose up -d --build
if ($LASTEXITCODE -ne 0) { Stop-WithMessage 'Échec du démarrage. Détails : docker compose logs app' }

$port = ((Get-Content .env | Where-Object { $_ -match '^EC_PORT=' }) -replace '^EC_PORT=', '')
if (-not $port) { $port = '8080' }
$url = "http://localhost:$port"

# Raccourci sur le bureau.
$lnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'EasyCompta.url'
"[InternetShortcut]`r`nURL=$url" | Set-Content -LiteralPath $lnk -Encoding ASCII

Write-Host -NoNewline 'Démarrage'
for ($i = 0; $i -lt 90; $i++) {
  try {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec 3 "$url/api/health" | Out-Null
    Write-Host ''
    Write-Host "EasyCompta est prêt : $url" -ForegroundColor Green
    Write-Host '1) Créez votre compte  2) Menu « Licence » : collez la clé reçue de l''éditeur.'
    Start-Process $url
    Read-Host 'Appuyez sur Entrée pour fermer'
    exit 0
  } catch { Write-Host -NoNewline '.'; Start-Sleep -Seconds 2 }
}
Stop-WithMessage 'EasyCompta ne répond pas encore. Détails : docker compose logs app'

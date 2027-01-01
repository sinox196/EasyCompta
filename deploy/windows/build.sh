#!/usr/bin/env bash
# Construit l'installateur Windows : dist/EasyCompta-Setup-<version>.exe
# Demande : bash, curl, unzip, npm, makensis (NSIS 3 : apt install nsis / choco install nsis).
# Usage : bash deploy/windows/build.sh [url du serveur de l'éditeur]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(cd "$HERE/../.." && pwd)"
VERSION="$(node -p "require('$ROOT/package.json').version")"
CLOUD_URL="${1:-${EC_CLOUD_URL:-https://easycompta-production.up.railway.app}}"
NODE_VERSION="${NODE_VERSION:-22.23.5}"
CACHE="$ROOT/dist/cache"
STAGING="$ROOT/dist/windows"
OUT="$ROOT/dist/EasyCompta-Setup-$VERSION.exe"

NSIS_OPTIONS=()
if [ "${EC_SYNC_PILOT:-0}" = 1 ]; then
  NSIS_OPTIONS+=(-DSYNC_PILOT)
  OUT="$ROOT/dist/EasyCompta-LocalSync-Pilote-$VERSION.exe"
fi

mkdir -p "$CACHE"
rm -rf "$STAGING"
mkdir -p "$STAGING/node" "$STAGING/app"

# 1. Node.js pour Windows (vérifié avec les sommes officielles).
ZIP="node-v$NODE_VERSION-win-x64.zip"
if [ ! -f "$CACHE/$ZIP" ]; then
  echo "Téléchargement de Node.js $NODE_VERSION (Windows 64 bits)…"
  curl -fsSL -o "$CACHE/$ZIP.part" "https://nodejs.org/dist/v$NODE_VERSION/$ZIP"
  curl -fsSL -o "$CACHE/SHASUMS256-$NODE_VERSION.txt" "https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt"
  expected="$(grep " $ZIP\$" "$CACHE/SHASUMS256-$NODE_VERSION.txt" | cut -d' ' -f1)"
  actual="$(sha256sum "$CACHE/$ZIP.part" | cut -d' ' -f1)"
  if [ -z "$expected" ] || [ "$expected" != "$actual" ]; then
    echo "Somme de contrôle de Node.js incorrecte." >&2
    exit 1
  fi
  mv "$CACHE/$ZIP.part" "$CACHE/$ZIP"
fi
unzip -q -o -j "$CACHE/$ZIP" "node-v$NODE_VERSION-win-x64/node.exe" -d "$STAGING/node"

# 2. Application (dépendances de production seulement, sans module natif).
cp -r "$ROOT/src" "$ROOT/public" "$ROOT/package.json" "$ROOT/package-lock.json" "$STAGING/app/"
(cd "$STAGING/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --loglevel=error)

# 3. Lanceur EasyCompta.exe, mise à jour en un clic (MiseAJour.exe), puis l'installateur.
cd "$HERE"
makensis -V2 -DVERSION="$VERSION" -DSTAGING="$STAGING" launcher.nsi
makensis -V2 -DVERSION="$VERSION" -DSTAGING="$STAGING" maj.nsi
makensis -V2 "${NSIS_OPTIONS[@]}" -DVERSION="$VERSION" -DSTAGING="$STAGING" -DCLOUD_URL="$CLOUD_URL" -DOUTFILE="$OUT" installer.nsi

echo "Installateur prêt : $OUT ($(du -h "$OUT" | cut -f1))"

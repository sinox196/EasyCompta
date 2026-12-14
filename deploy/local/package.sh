#!/usr/bin/env bash
# Prépare le paquet d'installation à envoyer aux cabinets : dist/easycompta-cabinet-<version>.zip
# Usage (depuis la racine du dépôt) : bash deploy/local/package.sh
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
VERSION=$(node -p "require('$ROOT/package.json').version")
OUT="$ROOT/dist"; NAME="easycompta-cabinet"
TMP=$(mktemp -d); DIR="$TMP/$NAME"
mkdir -p "$DIR/app" "$OUT"
cp -r "$ROOT/src" "$ROOT/public" "$ROOT/package.json" "$ROOT/package-lock.json" "$DIR/app/"
cp "$ROOT/deploy/local/Dockerfile" "$DIR/app/Dockerfile"
cp "$ROOT/deploy/local/docker-compose.yml" "$ROOT/deploy/local/env.exemple" "$ROOT/deploy/local/installer.sh" \
   "$ROOT/deploy/local/installer.ps1" "$ROOT/deploy/local/Installer EasyCompta.bat" "$ROOT/deploy/local/INSTALLATION.md" "$DIR/"
printf 'node_modules\n' > "$DIR/app/.dockerignore"
rm -f "$OUT/$NAME-$VERSION.zip"
(cd "$TMP" && zip -qr "$OUT/$NAME-$VERSION.zip" "$NAME")
rm -rf "$TMP"
echo "Paquet prêt : dist/$NAME-$VERSION.zip"

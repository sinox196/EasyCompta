#!/usr/bin/env bash
# Installation (ou mise à jour) d'EasyCompta au cabinet — Linux et macOS.
# Prérequis : Docker (Docker Desktop sur Mac). Les données sont gardées d'une version à l'autre.
set -euo pipefail
cd "$(dirname "$0")"

echo "== EasyCompta : installation au cabinet =="
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker n'est pas installé. Installez Docker Desktop : https://www.docker.com/products/docker-desktop/ puis relancez ce script."
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker n'est pas démarré. Lancez Docker Desktop, attendez qu'il soit prêt, puis relancez ce script."
  exit 1
fi

secret() { head -c 48 /dev/urandom | base64 | tr -dc 'A-Za-z0-9' | head -c "$1"; }
if [ ! -f .env ]; then
  cp env.exemple .env
  sed -i.bak "s/^DB_PASSWORD=.*/DB_PASSWORD=$(secret 32)/; s/^JWT_SECRET=.*/JWT_SECRET=$(secret 48)/" .env && rm -f .env.bak
  chmod 600 .env
  echo "Configuration créée (.env)."
else
  echo "Configuration existante gardée (.env) : mise à jour."
fi
mkdir -p sauvegardes

docker compose up -d --build

PORT=$(grep -E '^EC_PORT=' .env | cut -d= -f2); PORT=${PORT:-8080}
URL="http://localhost:${PORT}"
printf "Démarrage"
for _ in $(seq 1 90); do
  if curl -fs "$URL/api/health" >/dev/null 2>&1; then
    echo; echo "EasyCompta est prêt : $URL"
    echo "1) Créez votre compte  2) Menu « Licence » : collez la clé reçue de l'éditeur."
    (command -v xdg-open >/dev/null && xdg-open "$URL") || (command -v open >/dev/null && open "$URL") || true
    exit 0
  fi
  printf "."; sleep 2
done
echo; echo "EasyCompta ne répond pas encore. Détails : docker compose logs app"
exit 1

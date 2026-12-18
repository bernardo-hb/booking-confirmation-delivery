#!/bin/sh
set -eu

RUNTIME_DIR="${RUNTIME_DIR:-/app/data}"
mkdir -p "$RUNTIME_DIR"

# Generate credentials on first start and keep them on the data volume so
# restarts reuse the same API key and JWT secret.
if [ ! -f "$RUNTIME_DIR/.env" ]; then
  echo "No credentials found in $RUNTIME_DIR; generating API_KEY and JWT_SECRET..."
  (cd "$RUNTIME_DIR" && node /app/dist/scripts/seed-credentials.js)
fi
ln -sf "$RUNTIME_DIR/.env" /app/.env

export PORT="${PORT:-3000}"
export STORAGE_FILE="${STORAGE_FILE:-$RUNTIME_DIR/state.json}"

# Explicitly initialize storage on first start; existing state is never reset.
if [ ! -f "$STORAGE_FILE" ]; then
  node /app/dist/scripts/init-storage.js
fi

exec node /app/dist/main.js

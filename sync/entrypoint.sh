#!/bin/sh
set -eu

VAULT_PATH="${VAULT_PATH:-/vault}"
CONFIG_DIR_NAME="${CONFIG_DIR_NAME:-.obsidian}"
STATE_DIR="${HOME}/.config/obsidian-headless"
READY_MARKER="${STATE_DIR}/.sync-initialized"

log() {
  printf '[obsidian-sync] %s\n' "$1"
}

is_initialized() {
  [ -f "$READY_MARKER" ] && [ -d "${VAULT_PATH}/${CONFIG_DIR_NAME}" ]
}

apply_sync_config() {
  cd "$VAULT_PATH"
  if [ -n "${DEVICE_NAME:-}" ]; then
    ob sync-config --device-name "$DEVICE_NAME" 2>/dev/null || true
  fi
  if [ -n "${CONFLICT_STRATEGY:-}" ]; then
    ob sync-config --conflict-strategy "$CONFLICT_STRATEGY" 2>/dev/null || true
  fi
  if [ -n "${EXCLUDED_FOLDERS:-}" ]; then
    ob sync-config --excluded-folders "$EXCLUDED_FOLDERS" 2>/dev/null || true
  fi
  if [ -n "${FILE_TYPES:-}" ]; then
    ob sync-config --file-types "$FILE_TYPES" 2>/dev/null || true
  fi
  if [ -n "${SYNC_MODE:-}" ]; then
    ob sync-config --mode "$SYNC_MODE" 2>/dev/null || true
  fi
  if [ -n "${SYNC_CONFIGS:-}" ]; then
    ob sync-config --configs "$SYNC_CONFIGS" 2>/dev/null || true
  fi
}

bootstrap_from_secret_files() {
  token_file="${OBSIDIAN_AUTH_TOKEN_FILE:-}"
  if [ -z "$token_file" ] || [ ! -r "$token_file" ]; then
    return 1
  fi
  if [ -z "${VAULT_NAME:-}" ]; then
    log "ERROR: VAULT_NAME is required when bootstrapping from OBSIDIAN_AUTH_TOKEN_FILE." >&2
    exit 1
  fi

  log "Bootstrapping Obsidian Sync once from mounted secret files..."
  token_value="$(tr -d '\r\n' < "$token_file")"
  OBSIDIAN_AUTH_TOKEN="$token_value" ob login
  unset token_value

  mkdir -p "$VAULT_PATH"
  cd "$VAULT_PATH"
  password_file="${VAULT_PASSWORD_FILE:-}"
  if [ -n "$password_file" ] && [ -r "$password_file" ]; then
    password_value="$(tr -d '\r\n' < "$password_file")"
    ob sync-setup --vault "$VAULT_NAME" --config-dir "$CONFIG_DIR_NAME" --password "$password_value"
    unset password_value
  else
    ob sync-setup --vault "$VAULT_NAME" --config-dir "$CONFIG_DIR_NAME"
  fi

  mkdir -p "$STATE_DIR"
  touch "$READY_MARKER"
  return 0
}

trap 'exit 0' TERM INT

if ! is_initialized; then
  if ! bootstrap_from_secret_files; then
    log "Not configured yet. No Obsidian password or token is needed in .env."
    log "Run once interactively: docker exec -it obsidian-sync ob-setup"
    while ! is_initialized; do
      sleep 2 &
      wait $! || exit 0
    done
    log "Interactive setup complete."
  fi
fi

# Never carry secret environment variables into the long-running sync process.
unset OBSIDIAN_AUTH_TOKEN VAULT_PASSWORD 2>/dev/null || true

apply_sync_config
cd "$VAULT_PATH"
log "Starting continuous sync for ${VAULT_PATH}..."
exec ob sync --continuous

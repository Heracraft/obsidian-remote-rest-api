#!/bin/sh
set -eu

VAULT_PATH="${VAULT_PATH:-/vault}"
CONFIG_DIR_NAME="${CONFIG_DIR_NAME:-.obsidian}"
STATE_DIR="${HOME}/.config/obsidian-headless"
READY_MARKER="${STATE_DIR}/.sync-initialized"

if [ ! -t 0 ]; then
  printf '[obsidian-sync] Run with an interactive TTY: docker exec -it obsidian-sync ob-setup\n' >&2
  exit 2
fi

printf '[obsidian-sync] Step 1/2: Checking Obsidian login...\n'
if ! ob sync-list-remote >/dev/null 2>&1; then
  ob login
fi

printf '\n[obsidian-sync] Available remote vaults:\n'
ob sync-list-remote

vault_name="${VAULT_NAME:-}"
if [ -z "$vault_name" ]; then
  printf '\nEnter exact remote vault name to sync: '
  IFS= read -r vault_name
fi
if [ -z "$vault_name" ]; then
  printf '[obsidian-sync] Vault name cannot be empty.\n' >&2
  exit 1
fi

mkdir -p "$VAULT_PATH"
cd "$VAULT_PATH"

printf '\n[obsidian-sync] Step 2/2: Linking vault "%s" -> %s\n' "$vault_name" "$VAULT_PATH"
printf '[obsidian-sync] (If your vault uses end-to-end encryption, ob will prompt for the password interactively.)\n'
ob sync-setup --vault "$vault_name" --config-dir "$CONFIG_DIR_NAME"

mkdir -p "$STATE_DIR"
touch "$READY_MARKER"
printf '\n[obsidian-sync] Setup complete. Continuous sync will start automatically.\n'

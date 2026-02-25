#!/usr/bin/env bash
set -euo pipefail

install_node_user_level() {
  if command -v node >/dev/null 2>&1; then
    return 0
  fi

  if command -v nvm >/dev/null 2>&1; then
    nvm install --lts
    return 0
  fi

  if command -v fnm >/dev/null 2>&1; then
    fnm install --lts
    fnm use lts-latest
    return 0
  fi

  echo "Node.js is missing. Install Node.js LTS with nvm/fnm and rerun." >&2
  exit 1
}

install_node_user_level

if ! command -v npm >/dev/null 2>&1; then
  echo "npm is required." >&2
  exit 1
fi

npm install -g quantumbot

CONFIG_PATH="${HOME}/.quantumbot/config.json"
if [[ -f "$CONFIG_PATH" ]]; then
  printf "Config exists at %s. Overwrite? [y/N]: " "$CONFIG_PATH"
  read -r answer
  case "${answer:-}" in
    y|Y|yes|YES)
      quantumbot onboard --overwrite-config
      ;;
    *)
      echo "Keeping existing config."
      ;;
  esac
else
  quantumbot onboard
fi

echo "⚛️ QuantumBot installed"

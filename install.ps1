$ErrorActionPreference = 'Stop'

function Install-NodeUserLevel {
  if (Get-Command node -ErrorAction SilentlyContinue) {
    return
  }

  if (Get-Command nvm -ErrorAction SilentlyContinue) {
    nvm install lts
    return
  }

  if (Get-Command fnm -ErrorAction SilentlyContinue) {
    fnm install --lts
    fnm use lts-latest
    return
  }

  throw 'Node.js is missing. Install Node.js LTS with nvm/fnm and rerun.'
}

Install-NodeUserLevel

if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
  throw 'npm is required.'
}

npm install -g quantumbot

$configPath = Join-Path $HOME '.quantumbot/config.json'
if (Test-Path $configPath) {
  $answer = Read-Host "Config exists at $configPath. Overwrite? [y/N]"
  if ($answer -match '^(y|yes)$') {
    quantumbot onboard --overwrite-config
  } else {
    Write-Host 'Keeping existing config.'
  }
} else {
  quantumbot onboard
}

Write-Host '⚛️ QuantumBot installed'

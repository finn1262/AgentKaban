$ErrorActionPreference = "Stop"

$repo = "https://github.com/finn1262/openkaban.git"
$target = if ($env:OPENKABAN_HOME) { $env:OPENKABAN_HOME } else { Join-Path $HOME ".local/share/openkaban" }
$local = $PSScriptRoot

if ($local -and (Test-Path (Join-Path $local "package.json"))) {
  $target = $local
} elseif (Test-Path (Join-Path $target ".git")) {
  Write-Host "Updating OpenKaban in $target ..."
  git -C $target pull --ff-only
} else {
  Write-Host "Cloning OpenKaban into $target ..."
  New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
  git clone --depth 1 $repo $target
}

Push-Location $target
try {
  if (-not (Test-Path (Join-Path $target "node_modules"))) {
    Write-Host "Installing dependencies ..."
    npm install --no-audit --no-fund
  }
  if (-not (Test-Path (Join-Path $target "dist/gui-experimental.cjs"))) {
    Write-Host "Building the desktop GUI bundle ..."
    npm run build
  }
  node scripts/install.mjs --global
} finally {
  Pop-Location
}

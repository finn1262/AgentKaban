[CmdletBinding()]
param(
  [switch]$Uninstall,
  [switch]$NoBuild,
  [switch]$NoRune,
  [string]$Project,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest
)

$ErrorActionPreference = "Stop"

for ($i = 0; $i -lt $Rest.Count; $i++) {
  $arg = $Rest[$i]
  if ($arg -eq "--uninstall") {
    $Uninstall = $true
  } elseif ($arg -eq "--no-build") {
    $NoBuild = $true
  } elseif ($arg -eq "--no-rune") {
    $NoRune = $true
  } elseif ($arg -eq "--project") {
    $i++
    if ($i -ge $Rest.Count) { throw "--project needs a directory" }
    $Project = $Rest[$i]
  } elseif ($arg -like "--project=*") {
    $Project = $arg.Substring("--project=".Length)
  } elseif ($arg -eq "--global") {
    $Project = $null
  } elseif ($arg -eq "--help" -or $arg -eq "-h") {
    Write-Host "Usage: install.ps1 [-Uninstall] [-NoBuild] [-NoRune] [-Project <dir>]"
    exit 0
  } else {
    throw "Unknown option: $arg"
  }
}

if ($Project) {
  $Project = [System.IO.Path]::GetFullPath($Project)
}

$repo = "https://github.com/finn1262/AgentKaban.git"
$target = if ($env:AGENTKABAN_HOME) { $env:AGENTKABAN_HOME } else { Join-Path $HOME ".local/share/agentkaban" }
$local = $PSScriptRoot

foreach ($command in @("git", "node", "npm")) {
  if (-not (Get-Command $command -ErrorAction SilentlyContinue)) {
    throw "$command is required but was not found on PATH."
  }
}

if ($local -and (Test-Path (Join-Path $local "package.json"))) {
  $target = $local
} elseif (Test-Path (Join-Path $target ".git")) {
  Write-Host "Updating AgentKaban in $target ..."
  git -C $target pull --ff-only
  if ($LASTEXITCODE -ne 0) { throw "git pull failed in $target" }
} else {
  Write-Host "Cloning AgentKaban into $target ..."
  New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
  git clone --depth 1 $repo $target
  if ($LASTEXITCODE -ne 0) { throw "git clone failed for $target" }
}

Push-Location $target
try {
  if (-not $Uninstall -and -not $NoBuild) {
    if (-not (Test-Path (Join-Path $target "node_modules"))) {
      Write-Host "Installing dependencies ..."
      npm install --no-audit --no-fund
      if ($LASTEXITCODE -ne 0) { throw "npm install failed" }
    }
    if (-not (Test-Path (Join-Path $target "dist/gui-experimental.cjs"))) {
      Write-Host "Building the AgentKaban GUI bundle ..."
      npm run build
      if ($LASTEXITCODE -ne 0) { throw "npm run build failed" }
    }
  }

  $installArgs = @()
  if ($Uninstall) { $installArgs += "--uninstall" }
  if ($NoBuild -or $Uninstall) { $installArgs += "--no-build" }
  if ($NoRune) { $installArgs += "--no-rune" }
  if ($Project) { $installArgs += @("--project", $Project) }

  node scripts/install.mjs @installArgs
  if ($LASTEXITCODE -ne 0) { throw "scripts/install.mjs failed" }
} finally {
  Pop-Location
}

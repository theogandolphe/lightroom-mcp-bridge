<#
.SYNOPSIS
  Installs the Claude Lightroom Bridge: the Lightroom plugin, the Claude app extension, and points to the skill.

.DESCRIPTION
  Run it from a regular PowerShell window, NOT from Claude: the Claude app is an MSIX package and
  redirects writes to AppData to a private folder that Lightroom does not see.

  1. Lightroom plugin. If %APPDATA%\Adobe\Lightroom\Modules\ClaudeBridge.lrplugin already exists (a junction
     or a folder), it is left exactly as it is. Otherwise, depending on -Plugin:
       Link  junction to the repository plugin (developer mode, code changes are picked up on reload);
       Copy  a copy of the plugin without developer mode;
       Skip  nothing (choose it when the plugin was added with Plug-in Manager > Add);
       Ask   asks which of the three (default).
  2. Photoshop plugin (when Photoshop is installed). Builds dist\claude-photoshop-bridge.ccx when it is missing
     (or with -Build) and, depending on -Photoshop:
       Install  hands it to Adobe's UnifiedPluginInstallerAgent (the program Creative Cloud uses for .ccx files);
                if that program is missing or refuses, opens the file: Creative Cloud asks to "Install locally";
       Skip     nothing;
       Ask      asks (default).
     An installed plugin loads when Photoshop starts; one loaded with the UXP Developer Tool does not survive a
     restart. Both have the same id: unload the developer copy in the UXP Developer Tool before using the installed one.
  3. Claude app extension. Builds dist\claude-lightroom-bridge.mcpb when it is missing (or with -Build), then
     tells how to install it in the Claude app.
  4. Skill. Builds dist\lightroom-pro-edit.zip when it is missing and tells where to upload it.

  The script never deletes or overwrites anything outside the repository's own dist\ folder.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Plugin Skip -Build
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -NoOpen
  powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -Plugin Skip -Photoshop Install -Build
#>
param(
  [ValidateSet('Ask', 'Link', 'Copy', 'Skip')]
  [string]$Plugin = 'Ask',
  [ValidateSet('Ask', 'Install', 'Skip')]
  [string]$Photoshop = 'Ask',
  [switch]$Build,
  [switch]$NoOpen
)

$ErrorActionPreference = 'Stop'

$repo = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$source = Join-Path $repo 'plugin\ClaudeBridge.lrplugin'
$server = Join-Path $repo 'server'
$bundle = Join-Path $repo 'dist\claude-lightroom-bridge.mcpb'
$skill = Join-Path $repo 'dist\lightroom-pro-edit.zip'
$ccx = Join-Path $repo 'dist\claude-photoshop-bridge.ccx'
$upia = Join-Path ${env:CommonProgramFiles} 'Adobe\Adobe Desktop Common\RemoteComponents\UPI\UnifiedPluginInstallerAgent\UnifiedPluginInstallerAgent.exe'
$modules = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules'
$target = Join-Path $modules 'ClaudeBridge.lrplugin'

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }

function Invoke-Npm([string[]]$Arguments) {
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) {
    throw 'npm was not found. Install Node.js 20 or later (https://nodejs.org), then run this script again.'
  }
  Push-Location $server
  try {
    & npm @Arguments
    if ($LASTEXITCODE -ne 0) { throw "npm $($Arguments -join ' ') failed (exit code $LASTEXITCODE)." }
  } finally {
    Pop-Location
  }
}

function Confirm-Dependencies {
  if (-not (Test-Path -LiteralPath (Join-Path $server 'node_modules'))) {
    Write-Host 'Installing the server dependencies (npm install)...'
    Invoke-Npm @('install')
  }
}

# ---------------------------------------------------------------------------------------------------------------
Write-Step '1/4 Lightroom plugin'

if (Test-Path -LiteralPath $target) {
  $item = Get-Item -LiteralPath $target -Force
  if ($item.LinkType) {
    Write-Host "Already installed: $target is a link to $(@($item.Target)[0]). Left as it is."
  } else {
    Write-Host "Already installed: $target is a folder. Left as it is (never overwritten)."
    Write-Host 'To update a copied plugin: remove that folder yourself, then run this script again.'
  }
} else {
  $choice = $Plugin
  if ($choice -eq 'Ask') {
    Write-Host 'The plugin is not in the Lightroom Modules folder.'
    Write-Host '  L = link to this repository (developer mode; recommended while the project evolves)'
    Write-Host '  C = copy (no developer mode)'
    Write-Host '  S = skip: the plugin is already added through File > Plug-in Manager > Add'
    $answer = Read-Host 'Link, copy or skip? [L/C/S]'
    switch -Regex ($answer) {
      '^[Ll]' { $choice = 'Link' }
      '^[Cc]' { $choice = 'Copy' }
      default { $choice = 'Skip' }
    }
  }
  switch ($choice) {
    'Link' {
      New-Item -ItemType Directory -Force -Path $modules | Out-Null
      New-Item -ItemType Junction -Path $target -Target $source | Out-Null
      Write-Host "Plugin linked: $target -> $source"
    }
    'Copy' {
      New-Item -ItemType Directory -Force -Path $modules | Out-Null
      New-Item -ItemType Directory -Path $target | Out-Null
      # Everything except the developer-mode marker.
      Get-ChildItem -LiteralPath $source -Force | Where-Object { $_.Name -ne '.devmode' } | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $target -Recurse
      }
      Write-Host "Plugin copied to $target"
    }
    default {
      Write-Host 'Plugin step skipped. If Lightroom does not list "Claude Bridge" in File > Plug-in Manager,'
      Write-Host "add it there: Add, then pick $source"
    }
  }
}
Write-Host 'After a change of plugin files: restart Lightroom Classic, or File > Plug-in Manager >'
Write-Host 'Plug-in Author Tools > Reload Plug-in.'

# ---------------------------------------------------------------------------------------------------------------
Write-Step '2/4 Photoshop plugin'

$photoshopApps = @(Get-ChildItem -LiteralPath (Join-Path ${env:ProgramFiles} 'Adobe') -Directory -Filter 'Adobe Photoshop*' -ErrorAction SilentlyContinue)
if ($photoshopApps.Count -eq 0) {
  Write-Host 'Photoshop is not installed in Program Files\Adobe: step skipped (the Lightroom tools work without it).'
} else {
  Write-Host "Found: $(($photoshopApps | ForEach-Object { $_.Name }) -join ', ')"
  $choice = $Photoshop
  if ($choice -eq 'Ask') {
    Write-Host 'The Photoshop plugin lets Claude work on layers in Photoshop (tools ps_...).'
    $answer = Read-Host 'Install it? [Y/N]'
    if ($answer -match '^[Yy]') { $choice = 'Install' } else { $choice = 'Skip' }
  }
  if ($choice -eq 'Install') {
    if ($Build -or -not (Test-Path -LiteralPath $ccx)) {
      Confirm-Dependencies
      Write-Host 'Building the Photoshop plugin (npm run pack:ps)...'
      Invoke-Npm @('run', '-s', 'pack:ps')
    }
    Write-Host "Plugin: $ccx"
    $installed = $false
    if (Test-Path -LiteralPath $upia) {
      Write-Host 'Installing through Adobe UnifiedPluginInstallerAgent...'
      & $upia /install $ccx
      if ($LASTEXITCODE -eq 0) { $installed = $true } else { Write-Host "The installer answered exit code $LASTEXITCODE." }
    }
    if (-not $installed) {
      Write-Host 'Opening the file instead: Creative Cloud asks to "Install locally" (the plugin is not verified by Adobe'
      Write-Host 'because it was built here). Confirm both dialogs.'
      Invoke-Item -LiteralPath $ccx
    }
    Write-Host 'Then restart Photoshop. If the UXP Developer Tool has "Claude Bridge" loaded, unload it there first:'
    Write-Host 'both copies have the same id. Photoshop asks once to allow network and file access: allow both.'
  } else {
    Write-Host 'Photoshop plugin step skipped.'
  }
}

# ---------------------------------------------------------------------------------------------------------------
Write-Step '3/4 Claude app extension'

if ($Build -or -not (Test-Path -LiteralPath $bundle)) {
  Confirm-Dependencies
  Write-Host 'Building the extension (npm run pack)...'
  Invoke-Npm @('run', '-s', 'pack')
}
$size = [math]::Round((Get-Item -LiteralPath $bundle).Length / 1MB, 1)
Write-Host "Extension: $bundle ($size MB)"
# Windows does not associate .mcpb files with the Claude app (MSIX), so opening the file only shows the
# "Select an app" dialog: install it from inside the app instead (checked 2026-12-05).
Write-Host 'Install it in the Claude app: Settings > Extensions > Advanced settings > Install Extension, and pick the file'
Write-Host '(or drag it onto the Extensions page).'
if (-not $NoOpen) {
  try {
    Set-Clipboard -Value $bundle
    Write-Host 'Its path is on the clipboard: paste it in the file dialog.'
  } catch {
    Write-Host "Path: $bundle"
  }
}
Write-Host 'If an older "Claude Lightroom Bridge" entry was added by hand in the app config'
Write-Host '(Settings > Developer > Edit config, "mcpServers"), remove that entry so the tools are not listed twice.'

# ---------------------------------------------------------------------------------------------------------------
Write-Step '4/4 Skill'

if ($Build -or -not (Test-Path -LiteralPath $skill)) {
  Confirm-Dependencies
  Invoke-Npm @('run', '-s', 'pack:skill')
}
Write-Host "Skill: $skill"
Write-Host 'Upload it in the Claude app, in the Skills settings (Settings > Capabilities > Skills, or'
Write-Host 'Customize > Skills, depending on the app version). It replaces the "lightroom-pro-edit" skill'
Write-Host 'uploaded earlier: if the app shows both, remove the old one.'

Write-Host ''
Write-Host 'Then, with Lightroom Classic open, ask Claude: "check the Lightroom connection" (tool lr_status).' -ForegroundColor Green
Write-Host 'With Photoshop open: "check the Photoshop connection" (tool ps_status).' -ForegroundColor Green

<#
.SYNOPSIS
  Links the repository plugin into Lightroom's Modules folder (junction, no copy).

.DESCRIPTION
  Creates %APPDATA%\Adobe\Lightroom\Modules\ClaudeBridge.lrplugin -> <repo>\plugin\ClaudeBridge.lrplugin.
  Lightroom then loads the repository plugin at every start: code changes are picked up with
  "Reload Plug-in" (or hot-reloaded for commands\*.lua in developer mode).

  Run it from a regular PowerShell window, NOT from Claude: the Claude app is an MSIX package and
  redirects writes to AppData to a private folder that Lightroom does not see.

  The script never deletes anything: if the target folder already exists and is not the right
  junction, it stops without touching it. -Remove only removes the junction (never the repository).

  Alternative without a script: Lightroom > File > Plug-in Manager > Add,
  then pick the repository folder plugin\ClaudeBridge.lrplugin.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts\dev-link.ps1
  powershell -ExecutionPolicy Bypass -File scripts\dev-link.ps1 -Remove
#>
param([switch]$Remove)

$ErrorActionPreference = 'Stop'

$source = (Resolve-Path (Join-Path $PSScriptRoot '..\plugin\ClaudeBridge.lrplugin')).Path
$modules = Join-Path $env:APPDATA 'Adobe\Lightroom\Modules'
$link = Join-Path $modules 'ClaudeBridge.lrplugin'

function Get-JunctionTarget([string]$Path) {
  $item = Get-Item -LiteralPath $Path -Force
  if ($item.LinkType -eq 'Junction' -or $item.LinkType -eq 'SymbolicLink') {
    $target = @($item.Target)[0]
    if ($target) { return (Resolve-Path -LiteralPath $target).Path }
  }
  return $null
}

if ($Remove) {
  if (-not (Test-Path -LiteralPath $link)) {
    Write-Host "Nothing to remove: $link does not exist."
    exit 0
  }
  if ((Get-JunctionTarget $link) -eq $source) {
    # Removes the junction itself, without descending into the repository.
    [System.IO.Directory]::Delete($link)
    Write-Host "Junction removed: $link"
    exit 0
  }
  Write-Error "$link is not a junction to the repository: nothing was deleted."
}

New-Item -ItemType Directory -Force -Path $modules | Out-Null

if (Test-Path -LiteralPath $link) {
  if ((Get-JunctionTarget $link) -eq $source) {
    Write-Host "Already linked: $link -> $source"
    exit 0
  }
  Write-Error "$link already exists and does not point to the repository. Nothing was changed."
}

New-Item -ItemType Junction -Path $link -Target $source | Out-Null
Write-Host "Plugin linked: $link -> $source"
Write-Host 'Restart Lightroom Classic to load it (or Plug-in Manager > Plug-in Author Tools > Reload Plug-in).'

<#
.SYNOPSIS
  One-shot runner for the Chili Windows backend selection spike (design §8.4).

.DESCRIPTION
  Builds native/windows-sandbox (unless -SkipBuild), runs every check that does not
  need elevation in the current (normally non-elevated) token, then runs the checks
  that need Administrator (A2 WFP, B sandbox account) in an elevated PowerShell,
  and prints a summary. Every result is JSON under -OutDir; send that directory back.

  Nothing here enables a Chili backend. See ../README.md for what each check touches.

.PARAMETER OutDir
  Where report-user.json, report-admin.json and helper-probe.json are written.

.PARAMETER Only
  Comma-separated check ids (A1,A2,A3,A4,A5,A6,A7,B,W1). Empty = all.

.PARAMETER AllowProfileFixtures
  Let A1 put a fake key file into %USERPROFILE%\.ssh (removed afterwards).

.PARAMETER NoElevationPrompt
  Do not start an elevated PowerShell. In an already elevated shell (CI) all checks run in-process.

.PARAMETER SetupNetGroups
  ADMIN. Create local groups chili-net-marker / chili-net-0 / chili-net-1 and add the current
  user. You must sign out and back in before running A2 with real groups.

.PARAMETER RemoveNetGroups
  ADMIN. Delete the groups created by -SetupNetGroups.
#>
[CmdletBinding()]
param(
  [string]$OutDir = (Join-Path (Get-Location) "spike-results"),
  [string]$Only = "",
  [switch]$SkipBuild,
  [switch]$AllowProfileFixtures,
  [switch]$NoElevationPrompt,
  [switch]$SetupNetGroups,
  [switch]$RemoveNetGroups,
  [switch]$AdminPass
)

$ErrorActionPreference = "Stop"
$workspace = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$spikeExe = Join-Path $workspace "target\release\chili-windows-spike.exe"
$helperExe = Join-Path $workspace "target\release\chili-windows-helper.exe"
$netGroups = @("chili-net-marker", "chili-net-0", "chili-net-1")
$adminChecks = @("A2", "B")

function Test-Elevated {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  return (New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-GroupSid([string]$name) {
  try {
    return (New-Object Security.Principal.NTAccount($name)).Translate([Security.Principal.SecurityIdentifier]).Value
  } catch {
    return $null
  }
}

if ($SetupNetGroups -or $RemoveNetGroups) {
  if (-not (Test-Elevated)) { throw "-SetupNetGroups / -RemoveNetGroups need an elevated PowerShell (Run as administrator)." }
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  foreach ($group in $netGroups) {
    # cmd.exe swallows net.exe's stderr ("already a member"), which Windows PowerShell 5.1
    # would otherwise turn into a terminating error under $ErrorActionPreference = "Stop".
    if ($SetupNetGroups) {
      if (-not (Get-GroupSid $group)) { & cmd.exe /d /c "net localgroup `"$group`" /add /comment:`"Chili Windows spike (safe to delete)`" >nul 2>&1" }
      & cmd.exe /d /c "net localgroup `"$group`" `"$user`" /add >nul 2>&1"
    } else {
      if (Get-GroupSid $group) { & cmd.exe /d /c "net localgroup `"$group`" /delete >nul 2>&1" }
    }
  }
  if ($SetupNetGroups) {
    Write-Host "Groups ready. Sign out and back in, then run this script again; A2 will use the real groups."
  } else {
    Write-Host "Groups removed."
  }
  return
}

New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$OutDir = (Resolve-Path $OutDir).Path

if (-not $SkipBuild -and -not $AdminPass) {
  if (-not (Get-Command cargo -ErrorAction SilentlyContinue)) {
    throw "cargo not found. Install Rust from https://rustup.rs (MSVC toolchain + Visual Studio Build Tools), then rerun."
  }
  Push-Location $workspace
  try {
    & cargo build --locked --release
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }
  } finally {
    Pop-Location
  }
}
if (-not (Test-Path $spikeExe)) { throw "missing $spikeExe (build first or drop -SkipBuild)" }

# Real chili-net groups, when present in this logon's token, replace A2's stand-in groups.
$sids = $netGroups | ForEach-Object { Get-GroupSid $_ }
if (@($sids | Where-Object { $_ }).Count -eq 3) {
  $inToken = [Security.Principal.WindowsIdentity]::GetCurrent().Groups | ForEach-Object { $_.Value }
  if (@($sids | Where-Object { $inToken -contains $_ }).Count -eq 3) {
    $env:CHILI_SPIKE_NET_GROUPS = ($sids -join ",")
    Write-Host "A2 uses real groups: $($env:CHILI_SPIKE_NET_GROUPS)"
  } else {
    Write-Host "chili-net groups exist but are not in this logon's token yet: sign out and back in to use them."
  }
}

function Invoke-Spike([string[]]$ids, [string]$out) {
  $arguments = @("run", "--out", $out)
  if ($ids.Count -gt 0) { $arguments += @("--only", ($ids -join ",")) }
  if ($AllowProfileFixtures) { $arguments += "--allow-profile-fixtures" }
  & $spikeExe @arguments
  if ($LASTEXITCODE -ne 0) { Write-Warning "spike exited with $LASTEXITCODE for $out" }
}

$requested = @()
if ($Only.Trim()) { $requested = @($Only.Split(",") | ForEach-Object { $_.Trim().ToUpper() } | Where-Object { $_ }) }
$allIds = & $spikeExe list | ForEach-Object { ($_ -split "`t")[0] }
$selected = @(if ($requested.Count -gt 0) { $allIds | Where-Object { $requested -contains $_ } } else { $allIds })
$userIds = @($selected | Where-Object { $adminChecks -notcontains $_ })
$elevatedIds = @($selected | Where-Object { $adminChecks -contains $_ })
$elevated = Test-Elevated

if ($AdminPass) {
  # Re-entered through Start-Process -Verb RunAs.
  if ($elevatedIds.Count -gt 0) { Invoke-Spike $elevatedIds (Join-Path $OutDir "report-admin.json") }
  return
}

if ($elevated) {
  Write-Warning "Running elevated: A1/A3-A7/W1 then measure an Administrator token, not the normal UAC-filtered user token Chili would use. Prefer a non-elevated run on a real machine."
  if ($selected.Count -gt 0) { Invoke-Spike $selected (Join-Path $OutDir "report-user.json") }
} else {
  if ($userIds.Count -gt 0) { Invoke-Spike $userIds (Join-Path $OutDir "report-user.json") }
  if ($elevatedIds.Count -gt 0) {
    if ($NoElevationPrompt) {
      Write-Warning "Skipping $($elevatedIds -join ',') (need Administrator)."
    } else {
      Write-Host "Starting an elevated PowerShell for $($elevatedIds -join ',') (UAC prompt) ..."
      $self = $PSCommandPath
      $argList = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$self`"", "-AdminPass", "-SkipBuild", "-OutDir", "`"$OutDir`"", "-Only", ($elevatedIds -join ","))
      if ($AllowProfileFixtures) { $argList += "-AllowProfileFixtures" }
      Start-Process -FilePath "powershell.exe" -Verb RunAs -Wait -ArgumentList $argList
    }
  }
}

if (Test-Path $helperExe) {
  & $helperExe probe --json | Out-File -Encoding utf8 (Join-Path $OutDir "helper-probe.json")
}

$rows = @()
foreach ($file in @("report-user.json", "report-admin.json")) {
  $path = Join-Path $OutDir $file
  if (-not (Test-Path $path)) { continue }
  $report = Get-Content -Raw -Encoding UTF8 $path | ConvertFrom-Json
  foreach ($check in $report.checks) {
    $rows += [pscustomobject]@{ Id = $check.id; Status = $check.status; Report = $file; Summary = $check.summary }
  }
}
$rows | Sort-Object Id | Format-Table -AutoSize -Wrap
Write-Host "Results: $OutDir"

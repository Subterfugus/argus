#Requires -Version 7
<#
.SYNOPSIS
  Installs the Argus installer on a throwaway Windows PC and checks what it did. Run by .github/workflows/installer.yml
  on GitHub's runners. NEVER run it on a PC that has Argus or Jarvis installed for real: it installs, starts, kills and
  uninstalls the app, and writes test values into its database and the Run key.

.DESCRIPTION
  -Scenario clean    A PC with neither app: silent install, start Argus, its core answers, data in %APPDATA%\Argus,
                     the uninstall entry, Start menu shortcut, "start when I sign in", the copy of the installer it
                     hands to paired laptops; then a silent uninstall removes the app and keeps the data.
  -Scenario upgrade  A PC with Jarvis (-OldInstaller, e.g. 1.18.2) installed, used, running, with "start when I sign
                     in" switched off in Task Manager and an Argus's Chrome shortcut: the silent Argus install removes
                     Jarvis (exe, uninstall entry, Run value), starts Argus by itself (as an old laptop's updater
                     needs), keeps using %APPDATA%\Jarvis and %LOCALAPPDATA%\Jarvis\voice-browser, carries the
                     autostart and its Task Manager state over, renames the shortcut, and renames the assistant.

  Every check is printed as "ok" or "FAIL"; the script exits 1 if any failed. Logs and registry snapshots go to
  -LogDir either way.
#>
param(
  [Parameter(Mandatory)][ValidateSet('clean', 'upgrade')][string]$Scenario,
  [Parameter(Mandatory)][string]$Installer,
  [string]$OldInstaller,
  [string]$LogDir = (Join-Path ([IO.Path]::GetTempPath()) 'installer-test-logs')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$Installer = (Resolve-Path -LiteralPath $Installer).Path
if ($Scenario -eq 'upgrade') {
  if (-not $OldInstaller) { throw '-Scenario upgrade needs -OldInstaller (a Jarvis setup exe)' }
  $OldInstaller = (Resolve-Path -LiteralPath $OldInstaller).Path
}

$Local = $env:LOCALAPPDATA
$Roaming = $env:APPDATA
$ArgusDir = Join-Path $Local 'Argus'
$ArgusExe = Join-Path $ArgusDir 'Argus.exe'
$JarvisDir = Join-Path $Local 'Jarvis'
$JarvisExe = Join-Path $JarvisDir 'jarvis-desktop.exe'
$RunKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
# The autostart plugin writes HKLM's Run key first when the app runs as administrator, as everything does on GitHub's
# runners; on a normal PC it's HKCU. The installer reads both and writes HKCU.
$MachineRunKey = 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Run'
$ApprovedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$UninstallKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'
$StartMenu = [Environment]::GetFolderPath('Programs')
$DesktopDir = [Environment]::GetFolderPath('Desktop')
$Health = 'http://127.0.0.1:7717/health'
# Task Manager's "Disabled": 03 00 00 00 and the time it was switched off.
$DisabledBytes = [byte[]](3, 0, 0, 0, 0x10, 0x32, 0x54, 0x76, 0x98, 0xBA, 0xDC, 0x01)

$script:Failures = [Collections.Generic.List[string]]::new()
New-Item -ItemType Directory -Force -Path $LogDir | Out-Null

# --- reporting ----------------------------------------------------------------------------------------------------

function Step([string]$Text) { Write-Host "`n== $Text" -ForegroundColor Cyan }
function Pass([string]$Text) { Write-Host "  ok    $Text" -ForegroundColor Green }
function Fail([string]$Text) {
  Write-Host "  FAIL  $Text" -ForegroundColor Red
  Write-Host "::error::$Text"
  $script:Failures.Add($Text)
}
function Check([bool]$Ok, [string]$Text) { if ($Ok) { Pass $Text } else { Fail $Text } }
# For a failure that makes the checks after it meaningless.
function Must([bool]$Ok, [string]$Text) { if ($Ok) { Pass $Text } else { Fail $Text; throw "Stopped: $Text" } }

# --- helpers ------------------------------------------------------------------------------------------------------

function Wait-Until([scriptblock]$Condition, [int]$Seconds) {
  $deadline = [DateTime]::UtcNow.AddSeconds($Seconds)
  do {
    if (& $Condition) { return $true }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $deadline)
  return [bool](& $Condition)
}

# Start-Process -Wait in PowerShell 7 also waits for every process the installer starts (Argus itself after a
# migrating install), so wait for the installer's own process only.
function Invoke-Setup([string]$Exe, [string[]]$Arguments, [int]$Seconds = 300) {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-Process -FilePath $Exe -ArgumentList $Arguments -PassThru
  $null = $p.Handle # keeps the exit code readable after it ends
  if (-not $p.WaitForExit($Seconds * 1000)) {
    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
    throw "$(Split-Path -Leaf $Exe) $($Arguments -join ' ') didn't finish in $Seconds s"
  }
  Write-Host "  ($(Split-Path -Leaf $Exe) $($Arguments -join ' ') exited with $($p.ExitCode) after $([int]$sw.Elapsed.TotalSeconds) s)"
  return $p.ExitCode
}

# Runs <dir>\uninstall.exe /S as a user would. Without _?= it copies itself to %TEMP% (~nsuA.tmp\Un_A.exe) and returns
# at once, so the copy is caught and waited for, and its exit code returned (2 = it stopped part way).
function Invoke-Uninstall([string]$Dir) {
  $p = Start-Process -FilePath (Join-Path $Dir 'uninstall.exe') -ArgumentList '/S' -PassThru
  $copy = $null
  $null = Wait-Until {
    $script:UnCopy = Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $path = $null; try { $path = $_.Path } catch {}
      $path -and $path -like '*\~nsu*.tmp\*'
    } | Select-Object -First 1
    [bool]$script:UnCopy
  } 10
  $copy = $script:UnCopy
  if (-not $copy) {
    $p.WaitForExit(120000) | Out-Null
    Write-Host '  (the uninstaller ran without a copy in %TEMP%, or it finished before it was seen)'
    return $null
  }
  $null = $copy.Handle
  if (-not $copy.WaitForExit(180000)) { throw 'the uninstaller (its %TEMP% copy) didn''t finish in 180 s' }
  Write-Host "  (the uninstaller exited with $($copy.ExitCode))"
  return $copy.ExitCode
}

function Get-RunValue([string]$Name) { (Get-ItemProperty -LiteralPath $RunKey -Name $Name -ErrorAction SilentlyContinue)?.$Name }
function Get-MachineRunValue([string]$Name) { (Get-ItemProperty -LiteralPath $MachineRunKey -Name $Name -ErrorAction SilentlyContinue)?.$Name }
function Get-AnyRunValue([string]$Name) { $v = Get-RunValue $Name; if ($v) { $v } else { Get-MachineRunValue $Name } }
function Get-ApprovedValue([string]$Name) { (Get-ItemProperty -LiteralPath $ApprovedKey -Name $Name -ErrorAction SilentlyContinue)?.$Name }
function Get-Uninstall([string]$Name) { Get-ItemProperty -LiteralPath "$UninstallKey\$Name" -ErrorAction SilentlyContinue }

# Processes whose exe is inside a folder (the app and the core's node.exe).
function Get-ProcessesIn([string]$Dir) {
  $prefix = $Dir.TrimEnd('\') + '\'
  @(Get-Process -ErrorAction SilentlyContinue | Where-Object {
      $path = $null
      try { $path = $_.Path } catch {}
      $path -and $path.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)
    })
}

function Get-CoreHealth {
  try { return Invoke-RestMethod -Uri $Health -TimeoutSec 3 } catch { return $null }
}

function Wait-CoreHealth([int]$Seconds = 180) {
  $script:LastHealth = $null
  $null = Wait-Until { $script:LastHealth = Get-CoreHealth; [bool]($script:LastHealth -and $script:LastHealth.ok) } $Seconds
  return $script:LastHealth
}

function Stop-App([string]$Dir) {
  Get-ProcessesIn $Dir | Where-Object { $_.ProcessName -ne 'node' } | Stop-Process -Force -ErrorAction SilentlyContinue
  # The core lives in a kill-on-close job of the app, so it should go with it; give it a moment, then make sure.
  $null = Wait-Until { @(Get-ProcessesIn $Dir).Count -eq 0 } 15
  Get-ProcessesIn $Dir | Stop-Process -Force -ErrorAction SilentlyContinue
  $null = Wait-Until { @(Get-ProcessesIn $Dir).Count -eq 0 } 10
}

# jarvis.db's meta table, through node:sqlite (Node 22.5+; the workflow sets up Node 24).
$MetaJs = Join-Path $LogDir 'meta.mjs'
@'
import { DatabaseSync } from "node:sqlite";
const [file, op, key, value] = process.argv.slice(2);
const db = new DatabaseSync(file);
db.exec("PRAGMA busy_timeout = 5000");
if (op === "get") {
  const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  process.stdout.write(row ? String(row.value) : "");
} else if (op === "set") {
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)").run(key, value);
}
db.close();
'@ | Set-Content -LiteralPath $MetaJs -Encoding utf8
function Get-Meta([string]$Db, [string]$Key) {
  $out = & node --no-warnings $MetaJs $Db get $Key
  if ($LASTEXITCODE -ne 0) { throw "couldn't read $Key from $Db" }
  return ($out -join "`n")
}
function Set-Meta([string]$Db, [string]$Key, [string]$Value) {
  & node --no-warnings $MetaJs $Db set $Key $Value
  if ($LASTEXITCODE -ne 0) { throw "couldn't write $Key to $Db" }
}
function Get-AssistantName([string]$Db) {
  try {
    $raw = Get-Meta $Db 'settings'
    if (-not $raw) { return $null }
    return ($raw | ConvertFrom-Json).persona.name
  } catch {
    return $null # not written yet, or busy
  }
}

function New-Shortcut([string]$Path) {
  $shell = New-Object -ComObject WScript.Shell
  $lnk = $shell.CreateShortcut($Path)
  $lnk.TargetPath = Join-Path $env:WINDIR 'notepad.exe'
  $lnk.Save()
}

function Save-Logs {
  try {
    foreach ($d in @("$Roaming\Argus\logs", "$Roaming\Jarvis\logs")) {
      if (Test-Path -LiteralPath $d) { Copy-Item -LiteralPath $d -Destination (Join-Path $LogDir ((Split-Path -Leaf (Split-Path $d)) + '-logs')) -Recurse -Force }
    }
    foreach ($k in @('HKCU\Software\Microsoft\Windows\CurrentVersion\Run', 'HKCU\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run',
        'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Argus', 'HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\Jarvis',
        'HKCU\Software\Argus', 'HKCU\Software\jarvis')) {
      $out = & reg.exe query $k /s 2>&1
      Add-Content -LiteralPath (Join-Path $LogDir 'registry.txt') -Value "### $k`n$($out -join "`n")`n"
    }
    $tree = foreach ($d in @($ArgusDir, $JarvisDir, "$Roaming\Argus", "$Roaming\Jarvis")) {
      "### $d"
      if (Test-Path -LiteralPath $d) { Get-ChildItem -LiteralPath $d -Recurse -Depth 2 -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName } } else { '(missing)' }
    }
    $tree | Set-Content -LiteralPath (Join-Path $LogDir 'folders.txt')
    Get-Process -ErrorAction SilentlyContinue | Select-Object ProcessName, Id, @{ n = 'Path'; e = { try { $_.Path } catch { '' } } } |
      Format-Table -AutoSize | Out-String -Width 300 | Set-Content -LiteralPath (Join-Path $LogDir 'processes.txt')
  } catch {
    Write-Host "  (couldn't save every log: $($_.Exception.Message))"
  }
}

# --- scenarios ----------------------------------------------------------------------------------------------------

function Test-Clean {
  Step 'A PC with neither app'
  foreach ($d in @($ArgusDir, $JarvisDir, "$Roaming\Argus", "$Roaming\Jarvis")) { Must (-not (Test-Path -LiteralPath $d)) "nothing at $d yet" }

  Step 'Silent install'
  $code = Invoke-Setup $Installer @('/S')
  Must ($code -eq 0) "the installer exited with 0 (got $code)"
  Must (Test-Path -LiteralPath $ArgusExe) "Argus.exe is in $ArgusDir"
  Check (-not (Test-Path -LiteralPath $JarvisDir)) 'no Jarvis folder was made'
  Check (Test-Path -LiteralPath "$ArgusDir\updates\Argus-Setup.exe") 'the installer copy for paired laptops is in updates\'
  $entry = Get-Uninstall 'Argus'
  Check ([bool]$entry) 'an "Argus" uninstall entry'
  if ($entry) {
    Check ($entry.DisplayName -eq 'Argus') "its name is Argus (got '$($entry.DisplayName)')"
    Check ($entry.Publisher -eq 'Argus') "its publisher is Argus (got '$($entry.Publisher)')"
    Check ($entry.UninstallString -like "*$ArgusDir\uninstall.exe*") "it uninstalls from $ArgusDir"
  }
  Check (Test-Path -LiteralPath "$StartMenu\Argus.lnk") 'a Start menu shortcut "Argus"'
  Check ($null -eq (Get-Uninstall 'Jarvis')) 'no "Jarvis" uninstall entry'
  Check (@(Get-Process -Name Argus -ErrorAction SilentlyContinue).Count -eq 0) "a silent install that replaced nothing doesn't start Argus"

  Step 'First start'
  Start-Process -FilePath $ArgusExe | Out-Null
  $h = Wait-CoreHealth 180
  Must ([bool]$h) "Argus's core answers on $Health"
  $version = (Get-Item -LiteralPath $ArgusExe).VersionInfo.ProductVersion
  Check ($h.version -and $version.StartsWith($h.version)) "the core is this build's ($($h.version), Argus.exe $version)"
  Check (Test-Path -LiteralPath "$Roaming\Argus\jarvis.db") 'its data is in %APPDATA%\Argus'
  Check (-not (Test-Path -LiteralPath "$Roaming\Jarvis")) 'no %APPDATA%\Jarvis'
  Check (Test-Path -LiteralPath "$Roaming\Argus\logs\core.log") 'core.log is in %APPDATA%\Argus\logs'
  $null = Wait-Until { [bool](Get-AnyRunValue 'Argus') } 20
  $run = Get-AnyRunValue 'Argus'
  $hive = if (Get-RunValue 'Argus') { 'HKCU' } else { 'HKLM' }
  Check ($run -and $run -like "*$ArgusExe*--autostart*") "starts when the user signs in ($hive Run 'Argus' = '$run')"
  Check ($null -eq (Get-AnyRunValue 'Jarvis')) "no Run 'Jarvis'"
  $db = "$Roaming\Argus\jarvis.db"
  if (Test-Path -LiteralPath $db) {
    $null = Wait-Until { [bool](Get-AssistantName $db) } 20
    Check ((Get-AssistantName $db) -eq 'Argus') "the assistant is called Argus (got '$(Get-AssistantName $db)')"
  }

  Step 'Silent uninstall, Argus still running'
  $uninstaller = Join-Path $ArgusDir 'uninstall.exe'
  $code = Invoke-Uninstall $ArgusDir
  Check ($null -eq $code -or $code -eq 0) "the uninstaller finished (exit $code)"
  $gone = Wait-Until { -not (Test-Path -LiteralPath $ArgusExe) -and -not (Get-Uninstall 'Argus') -and -not (Test-Path -LiteralPath $uninstaller) } 60
  Check $gone 'Argus.exe, uninstall.exe and the uninstall entry are gone'
  Check (@(Get-ProcessesIn $ArgusDir).Count -eq 0) 'nothing runs from the install folder'
  Check ($null -eq (Get-RunValue 'Argus')) "HKCU Run 'Argus' is gone"
  if (Get-MachineRunValue 'Argus') {
    Write-Host "  (HKLM Run 'Argus' is left: the app wrote it there because it ran as administrator, and Tauri's uninstaller only clears HKCU's)"
  }
  Check (-not (Test-Path -LiteralPath "$StartMenu\Argus.lnk")) 'the Start menu shortcut is gone'
  Check (Test-Path -LiteralPath "$Roaming\Argus\jarvis.db") 'the data in %APPDATA%\Argus stays'
  if (Test-Path -LiteralPath $ArgusDir) {
    $left = @(Get-ChildItem -LiteralPath $ArgusDir -Recurse -File -Force -ErrorAction SilentlyContinue)
    Write-Host "  (left in $ArgusDir`: $($left.Count) files$(if ($left.Count) { ', e.g. ' + (($left | Select-Object -First 5 | ForEach-Object { $_.FullName.Substring($ArgusDir.Length) }) -join ', ') }))"
  }
}

function Test-Upgrade {
  # Argus goes into the old app's folder, so its node.exe keeps the path the firewall rules name.
  $InDir = $JarvisDir
  $InExe = Join-Path $InDir 'Argus.exe'
  $NodeExe = Join-Path $InDir 'resources\core\node.exe'
  $RuleName = 'argus-installer-test node'

  Step 'A PC with neither app'
  foreach ($d in @($ArgusDir, $JarvisDir, "$Roaming\Argus", "$Roaming\Jarvis")) { Must (-not (Test-Path -LiteralPath $d)) "nothing at $d yet" }

  Step "Jarvis ($(Split-Path -Leaf $OldInstaller)), installed and used"
  $code = Invoke-Setup $OldInstaller @('/S')
  Must ($code -eq 0 -and (Test-Path -LiteralPath $JarvisExe)) "Jarvis installed in $JarvisDir (exit $code)"
  Start-Process -FilePath $JarvisExe | Out-Null
  $h = Wait-CoreHealth 180
  Must ([bool]$h) "Jarvis's core answers on $Health"
  $oldVersion = $h.version
  Pass "it is Jarvis $oldVersion"
  $db = "$Roaming\Jarvis\jarvis.db"
  Must (Test-Path -LiteralPath $db) 'Jarvis made %APPDATA%\Jarvis\jarvis.db'
  $null = Wait-Until { [bool](Get-AnyRunValue 'Jarvis') } 20
  $oldRun = Get-AnyRunValue 'Jarvis'
  Must ([bool]$oldRun) "Jarvis's first start turned on Run 'Jarvis' = '$oldRun'"
  if (-not (Get-RunValue 'Jarvis')) {
    # Put it where a user's own (not administrator) Jarvis keeps it.
    if (-not (Test-Path -LiteralPath $RunKey)) { New-Item -Path $RunKey -Force | Out-Null }
    New-ItemProperty -LiteralPath $RunKey -Name 'Jarvis' -PropertyType String -Value $oldRun -Force | Out-Null
    Remove-ItemProperty -LiteralPath $MachineRunKey -Name 'Jarvis' -ErrorAction SilentlyContinue
    Pass "moved it from HKLM (this runner runs everything as administrator) to HKCU, as on a user's PC"
  }
  $null = Wait-Until { [bool](Get-AssistantName $db) } 20
  Must ((Get-AssistantName $db) -eq 'Jarvis') "Jarvis stored the assistant's name as Jarvis (got '$(Get-AssistantName $db)')"

  Stop-App $JarvisDir
  Must (@(Get-ProcessesIn $JarvisDir).Count -eq 0) 'Jarvis stopped to leave the markers'
  Set-Meta $db 'ci.marker' 'kept-through-the-rename'
  $voiceBrowser = Join-Path $JarvisDir 'voice-browser'
  New-Item -ItemType Directory -Force -Path $voiceBrowser | Out-Null
  Set-Content -LiteralPath "$voiceBrowser\ci-marker.txt" -Value 'google voice sign-in'
  # The user switched "start when I sign in" off in Task Manager: it must stay off.
  if (-not (Test-Path -LiteralPath $ApprovedKey)) { New-Item -Path $ApprovedKey -Force | Out-Null }
  New-ItemProperty -LiteralPath $ApprovedKey -Name 'Jarvis' -PropertyType Binary -Value $DisabledBytes -Force | Out-Null
  New-Shortcut "$StartMenu\Jarvis's Chrome.lnk"
  New-Shortcut "$DesktopDir\Jarvis's Chrome.lnk"
  # What clicking Allow on Windows' firewall prompt made for the old core.
  New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Action Allow -Program $NodeExe -Profile Any | Out-Null
  Pass 'markers: a meta row, voice-browser\ci-marker.txt, Task Manager "Disabled", two Chrome shortcuts, a firewall rule for the old node.exe'

  # Running when the installer comes (as on a main PC where the owner runs it by hand).
  Start-Process -FilePath $JarvisExe | Out-Null
  Must ([bool](Wait-CoreHealth 180)) 'Jarvis is running again'

  Step 'Silent Argus install over it'
  $code = Invoke-Setup $Installer @('/S')
  Must ($code -eq 0) "the installer exited with 0 (got $code)"

  Step 'Jarvis is gone'
  Check (-not (Test-Path -LiteralPath $JarvisExe)) 'jarvis-desktop.exe is gone'
  Check (@(Get-Process -Name 'jarvis-desktop' -ErrorAction SilentlyContinue).Count -eq 0) 'Jarvis isn''t running'
  Check ($null -eq (Get-Uninstall 'Jarvis')) 'the "Jarvis" uninstall entry is gone'
  Check (-not (Test-Path -LiteralPath 'HKCU:\Software\jarvis\Jarvis')) 'HKCU\Software\jarvis\Jarvis is gone'
  Check ($null -eq (Get-AnyRunValue 'Jarvis')) "Run 'Jarvis' is gone"
  Check ($null -eq (Get-ApprovedValue 'Jarvis')) "Task Manager's 'Jarvis' entry is gone"
  Check (-not (Test-Path -LiteralPath "$StartMenu\Jarvis.lnk")) 'the Start menu shortcut "Jarvis" is gone'

  Step 'Argus is in the old folder and running'
  Check (Test-Path -LiteralPath $InExe) "Argus.exe is in $InDir"
  Check (-not (Test-Path -LiteralPath $ArgusDir)) "no $ArgusDir was made"
  $entry = Get-Uninstall 'Argus'
  Check ($entry -and $entry.InstallLocation -eq "`"$InDir`"") "the ""Argus"" uninstall entry points at $InDir (got $(if ($entry) { $entry.InstallLocation }))"
  Check ((Get-ItemProperty -LiteralPath 'HKCU:\Software\Argus\Argus' -ErrorAction SilentlyContinue)?.'(default)' -eq $InDir) 'the next update will find that folder (HKCU\Software\Argus\Argus)'
  Check (Test-Path -LiteralPath "$StartMenu\Argus.lnk") 'a Start menu shortcut "Argus"'
  Check (Test-Path -LiteralPath "$InDir\updates\Argus-Setup.exe") 'the installer copy for paired laptops is in updates\'
  $ruleProgram = (Get-NetFirewallRule -DisplayName $RuleName | Get-NetFirewallApplicationFilter).Program
  Check ($ruleProgram -eq $NodeExe -and (Test-Path -LiteralPath $ruleProgram)) "the firewall rule still names an existing file ($ruleProgram)"
  Check (Wait-Until { @(Get-Process -Name Argus -ErrorAction SilentlyContinue).Count -gt 0 } 30) 'the installer started Argus by itself'
  $h = Wait-CoreHealth 180
  Must ([bool]$h) "Argus's core answers on $Health"
  Check ($h.version -ne $oldVersion) "it is Argus's core, not Jarvis's ($oldVersion -> $($h.version))"
  $core = @(Get-ProcessesIn $InDir | Where-Object { $_.ProcessName -eq 'node' })
  Check ($core.Count -gt 0) "the core runs from $NodeExe"

  Step 'Data and settings carried over'
  Check (Test-Path -LiteralPath $db) 'still %APPDATA%\Jarvis\jarvis.db'
  Check (-not (Test-Path -LiteralPath "$Roaming\Argus")) 'no %APPDATA%\Argus was made'
  Check ((Get-Meta $db 'ci.marker') -eq 'kept-through-the-rename') 'the marker row is still in jarvis.db'
  $null = Wait-Until { (Get-AssistantName $db) -eq 'Argus' } 30
  Check ((Get-AssistantName $db) -eq 'Argus') "the stored assistant name Jarvis became Argus (got '$(Get-AssistantName $db)')"
  Check ((Get-Meta $db 'settingsRev') -eq '3') "settingsRev is 3 (got '$(Get-Meta $db 'settingsRev')')"
  Check ((Get-Content -LiteralPath "$voiceBrowser\ci-marker.txt" -ErrorAction SilentlyContinue) -eq 'google voice sign-in') 'voice-browser (the Google Voice sign-in) is intact'
  $run = Get-RunValue 'Argus'
  Check ($run -eq "`"$InExe`" --autostart") "Run 'Argus' carried over as '$run'"
  Check ($null -eq (Get-MachineRunValue 'Argus')) 'and only in HKCU'
  $approved = Get-ApprovedValue 'Argus'
  Check ($approved -and ([Convert]::ToHexString($approved) -eq [Convert]::ToHexString($DisabledBytes))) "and stays switched off in Task Manager ($(if ($approved) { [Convert]::ToHexString($approved) } else { 'none' }))"
  Check ((Test-Path -LiteralPath "$StartMenu\Argus's Chrome.lnk") -and -not (Test-Path -LiteralPath "$StartMenu\Jarvis's Chrome.lnk")) "Start menu: Jarvis's Chrome.lnk became Argus's Chrome.lnk"
  Check ((Test-Path -LiteralPath "$DesktopDir\Argus's Chrome.lnk") -and -not (Test-Path -LiteralPath "$DesktopDir\Jarvis's Chrome.lnk")) "Desktop: Jarvis's Chrome.lnk became Argus's Chrome.lnk"

  Step 'The same installer again, silently (an Argus-to-Argus update), Argus running'
  $code = Invoke-Setup $Installer @('/S')
  Check ($code -eq 0) "the installer exited with 0 (got $code)"
  Check (Test-Path -LiteralPath $InExe) "Argus.exe is still in $InDir"
  Check (-not (Test-Path -LiteralPath $ArgusDir)) "no $ArgusDir was made"
  $entries = @(Get-ChildItem -LiteralPath $UninstallKey | ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } |
      Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -in @('Argus', 'Jarvis') })
  Check ($entries.Count -eq 1 -and $entries[0].DisplayName -eq 'Argus') "one uninstall entry, Argus's (found $($entries.Count))"
  Check ((Get-RunValue 'Argus') -eq "`"$InExe`" --autostart") "Run 'Argus' unchanged"
  Check ((Get-Meta $db 'ci.marker') -eq 'kept-through-the-rename') 'the marker row is still in jarvis.db'
  Check ((Get-Content -LiteralPath "$voiceBrowser\ci-marker.txt" -ErrorAction SilentlyContinue) -eq 'google voice sign-in') 'voice-browser is intact'
  Check (Test-Path -LiteralPath $NodeExe) "the firewall rule's node.exe is still there"
  Start-Process -FilePath $InExe | Out-Null
  Check ([bool](Wait-CoreHealth 180)) 'Argus starts again after the update'

  Step 'Silent uninstall from the old folder, Argus running'
  $code = Invoke-Uninstall $InDir
  Check ($null -eq $code -or $code -eq 0) "the uninstaller finished (exit $code)"
  $gone = Wait-Until { -not (Test-Path -LiteralPath $InExe) -and -not (Get-Uninstall 'Argus') -and -not (Test-Path -LiteralPath "$InDir\uninstall.exe") } 60
  Check $gone 'Argus.exe, uninstall.exe and the uninstall entry are gone'
  Check (@(Get-ProcessesIn $InDir).Count -eq 0) 'nothing runs from the folder'
  Check ((Get-Content -LiteralPath "$voiceBrowser\ci-marker.txt" -ErrorAction SilentlyContinue) -eq 'google voice sign-in') 'voice-browser stays'
  Check (Test-Path -LiteralPath $db) 'the data in %APPDATA%\Jarvis stays'
  if (Test-Path -LiteralPath $InDir) {
    Write-Host "  (left in $InDir`: $((Get-ChildItem -LiteralPath $InDir -Force | ForEach-Object Name) -join ', '))"
  }
}

# --- run ----------------------------------------------------------------------------------------------------------

try {
  if ($Scenario -eq 'clean') { Test-Clean } else { Test-Upgrade }
} catch {
  if (-not $_.Exception.Message.StartsWith('Stopped:')) { Fail "the test script broke: $($_.Exception.Message) ($($_.InvocationInfo.PositionMessage))" }
} finally {
  Save-Logs
}

Write-Host ''
if ($script:Failures.Count) {
  Write-Host "$($script:Failures.Count) check(s) failed in the $Scenario scenario:" -ForegroundColor Red
  $script:Failures | ForEach-Object { Write-Host "  - $_" -ForegroundColor Red }
  exit 1
}
Write-Host "Every check passed in the $Scenario scenario." -ForegroundColor Green
exit 0

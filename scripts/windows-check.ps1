param([Parameter(Mandatory=$true)][string]$Archive)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
$OutputEncoding = [Console]::OutputEncoding
$SourceRoot = Split-Path -Parent $PSScriptRoot
$Pins = Get-Content -LiteralPath (Join-Path $SourceRoot 'runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not ('FlowSlateCanonicalPath' -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class FlowSlateCanonicalPath {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    public static extern uint GetLongPathName(string shortPath, StringBuilder longPath, uint length);
}
'@
}
$ParentBuffer = New-Object Text.StringBuilder 32768
$ParentLength = [FlowSlateCanonicalPath]::GetLongPathName([IO.Path]::GetFullPath($env:TEMP), $ParentBuffer, [uint32]$ParentBuffer.Capacity)
if ($ParentLength -eq 0 -or $ParentLength -ge $ParentBuffer.Capacity) { throw 'Cannot resolve the Windows temporary folder.' }
$TempParent = [IO.Path]::GetFullPath($ParentBuffer.ToString()).TrimEnd('\')
if ($TempParent.Length -le 3) { throw 'Invalid Windows temporary folder.' }
$TempName = "FS 日本語 ไทย " + [Guid]::NewGuid().ToString('N').Substring(0,8)
$ExpectedTemp = [IO.Path]::GetFullPath((Join-Path $TempParent $TempName))
$Temp = $ExpectedTemp
$TempCreated = $false
$Process = $null
$Failure = $null
$EnvironmentNames = @('AZURE_CONFIG_DIR', 'FLOWSLATE_OPEN_BROWSER', 'FLOWSLATE_AZ', 'FLOWSLATE_AZ_ARGS', 'FLOWSLATE_PORT', 'AZURE_CORE_COLLECT_TELEMETRY', 'AZURE_CORE_ENABLE_BROKER_ON_WINDOWS', 'AZURE_CORE_LOGIN_EXPERIENCE_V2', 'AZURE_LOGGING_ENABLE_LOG_FILE', 'PYTHONIOENCODING')
$PreviousEnvironment = @{}
foreach ($Name in $EnvironmentNames) { $PreviousEnvironment[$Name] = [Environment]::GetEnvironmentVariable($Name, 'Process') }
function Read-SharedText([string]$Path) {
    $Share = [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete
    $Stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read, $Share)
    try {
        $Reader = New-Object IO.StreamReader($Stream, [Text.Encoding]::UTF8, $true)
        try { return $Reader.ReadToEnd() } finally { $Reader.Dispose() }
    } finally { $Stream.Dispose() }
}
try {
    New-Item -ItemType Directory -Path $Temp | Out-Null
    $TempCreated = $true
    Expand-Archive -LiteralPath (Resolve-Path -LiteralPath $Archive).Path -DestinationPath $Temp
    $App = @(Get-ChildItem -LiteralPath $Temp -Directory)
    if ($App.Count -ne 1) { throw 'The ZIP must contain one application folder.' }
    $Root = $App[0].FullName
    if ((Test-Path -LiteralPath (Join-Path $Root 'node_modules')) -or (Test-Path -LiteralPath (Join-Path $Root '.runtime'))) { throw 'The candidate contains development state.' }
    $Launchers = @(Get-ChildItem -LiteralPath $Root -Filter '*.cmd' -File | Select-Object -ExpandProperty Name)
    if ($Launchers.Count -ne 1 -or $Launchers[0] -ne 'Start FlowSlate.cmd') { throw 'The candidate must expose only Start FlowSlate.cmd at the root.' }
    $PowerShell = Join-Path $env:SystemRoot 'System32/WindowsPowerShell/v1.0/powershell.exe'
    $Start = Join-Path $Root 'scripts/start.ps1'
    $env:AZURE_CONFIG_DIR = Join-Path $Temp 'azure-config'
    $env:FLOWSLATE_OPEN_BROWSER = '0'
    & (Join-Path $Root 'Start FlowSlate.cmd') -PrepareOnly -NoBrowser
    if ($LASTEXITCODE -ne 0) { throw 'Clean official-runtime provisioning failed.' }
    $Node = Join-Path $Root ".runtime/node-v$($Pins.node)-win-x64/node.exe"
    $Azure = Join-Path $Root ".runtime/azure-cli-$($Pins.azureCli)/bin/az.cmd"
    if (-not (Test-Path -LiteralPath $Node) -or -not (Test-Path -LiteralPath $Azure)) { throw 'Pinned tools were not installed.' }
    $env:FLOWSLATE_AZ = $Azure
    $env:FLOWSLATE_AZ_ARGS = '["version","--output","json"]'
    $env:AZURE_CORE_COLLECT_TELEMETRY = 'false'
    $env:AZURE_CORE_ENABLE_BROKER_ON_WINDOWS = 'false'
    $env:AZURE_CORE_LOGIN_EXPERIENCE_V2 = 'off'
    $env:AZURE_LOGGING_ENABLE_LOG_FILE = 'false'
    $Version = & $PowerShell -NoLogo -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root 'scripts/run-az.ps1')
    if ($LASTEXITCODE -ne 0 -or ($Version -join "`n" | ConvertFrom-Json).'azure-cli' -ne $Pins.azureCli) { throw 'The shipped CLI wrapper did not execute the pinned CLI.' }
    # The launcher announces every download address before requesting it.
    $Startup = @(& (Join-Path $Root 'scripts/ensure-tools.ps1') 6>&1)
    if (@($Startup | Where-Object { "$_" -match 'https?://' }).Count) { throw 'Unexpected download during installed startup.' }
    $Installed = $Startup[-1]
    if ([IO.Path]::GetFullPath($Installed.node) -ne [IO.Path]::GetFullPath($Node) -or [IO.Path]::GetFullPath($Installed.az) -ne [IO.Path]::GetFullPath($Azure)) { throw 'Installed runtime selection changed.' }
    $env:FLOWSLATE_PORT = '0'
    $Out = Join-Path $Temp 'startup.txt'
    $Err = Join-Path $Temp 'startup-error.txt'
    $Process = Start-Process -FilePath $PowerShell -ArgumentList @('-NoLogo','-NoProfile','-ExecutionPolicy','Bypass','-File',('"' + $Start + '"'),'-NoBrowser') -WindowStyle Hidden -PassThru -RedirectStandardOutput $Out -RedirectStandardError $Err
    $Address = $null
    for ($i=0; $i -lt 100; $i++) {
        if ($Process.HasExited) { throw "Installed launcher exited: $(Read-SharedText $Err) $(Read-SharedText $Out)" }
        if (Test-Path -LiteralPath $Out) {
            $Text = Read-SharedText $Out
            if ($Text -match 'http://127\.0\.0\.1:\d+') { $Address = $Matches[0]; break }
        }
        Start-Sleep -Milliseconds 200
    }
    if (-not $Address) { throw 'Installed launcher did not print a loopback address.' }
    foreach ($Log in @($Out, $Err)) {
        $ConsoleText = Read-SharedText $Log
        if ($ConsoleText -match '[^\x20-\x7E\r\n]') { throw 'Launcher output contains non-ASCII characters.' }
    }
    $Health = Invoke-RestMethod -UseBasicParsing -Uri "$Address/api/health"
    if ($Health.status -ne 'ready' -or $Health.application -ne 'FlowSlate') { throw 'Wrong installed application response.' }
    $Session = Invoke-RestMethod -UseBasicParsing -Uri "$Address/api/session"
    if ($null -ne $Session.tenantId -or $null -ne $Session.account) { throw 'Candidate unexpectedly contains organization/account data.' }
    $Body = '{"$schema":"test","contentVersion":"1","triggers":{},"actions":{"日本語_ไทย":{"type":"Compose","inputs":"保持"}}}'
    $Result = Invoke-RestMethod -UseBasicParsing -Uri "$Address/api/definition/inspect" -Method Post -Headers @{Origin=$Address} -ContentType 'text/plain;charset=UTF-8' -Body ([Text.Encoding]::UTF8.GetBytes($Body))
    if (-not $Result.ok -or $Result.summary.actions -ne 1) { throw 'Installed HTTP/core Unicode inspection failed.' }
    & $PowerShell -NoLogo -NoProfile -ExecutionPolicy Bypass -File $Start -PrepareOnly -NoBrowser
    if ($LASTEXITCODE -eq 0) { throw 'A second launcher bypassed the active instance lock.' }
    $Identity = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
    $Admin = $Identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
    $SuccessMessage = "Verified real Windows ZIP provisioning, pinned Azure CLI wrapper, installed startup without new download, Unicode path/data and second-launch rejection. Elevated runner: $Admin. No Microsoft sign-in or real flow write was attempted."
} catch {
    $Failure = $_
} finally {
    try {
        if ($Process -and -not $Process.HasExited) {
            $PreviousErrorAction = $ErrorActionPreference
            try {
                $ErrorActionPreference = 'Continue'
                & taskkill.exe /PID $Process.Id /T /F 2>$null | Out-Null
            } finally { $ErrorActionPreference = $PreviousErrorAction }
            if (-not $Process.WaitForExit(10000)) { throw 'The owned launcher did not stop.' }
        }
        $CleanupTarget = [IO.Path]::GetFullPath($Temp)
        if (-not $CleanupTarget.Equals($ExpectedTemp, [StringComparison]::OrdinalIgnoreCase) -or
            -not $CleanupTarget.StartsWith($TempParent + '\', [StringComparison]::OrdinalIgnoreCase)) {
            throw 'The temporary cleanup target is invalid.'
        }
        if ($TempCreated -and (Test-Path -LiteralPath $CleanupTarget)) {
            $Entry = Get-Item -LiteralPath $CleanupTarget -Force
            if (($Entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'The temporary cleanup target is a reparse point.' }
            $ExtendedPath = if ($CleanupTarget.StartsWith('\\')) { '\\?\UNC\' + $CleanupTarget.Substring(2) } else { '\\?\' + $CleanupTarget }
            [IO.Directory]::Delete($ExtendedPath, $true)
        }
    } catch {
        if ($Failure) { Write-Warning 'Temporary cleanup failed after the original check error.' }
        else { $Failure = $_ }
    }
    foreach ($Name in $EnvironmentNames) {
        try { [Environment]::SetEnvironmentVariable($Name, $PreviousEnvironment[$Name], 'Process') }
        catch {
            if ($Failure) { Write-Warning 'Environment restoration failed after the original check error.' }
            else { $Failure = $_ }
        }
    }
}
if ($Failure) { throw $Failure }
Write-Output $SuccessMessage
# The expected second-launch refusal is not the result of this successful check.
$global:LASTEXITCODE = 0

param([ValidateSet('ja', 'th', 'en')][string]$Language)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
if (-not $Language) {
    $UserLanguages = try { (Get-ItemProperty -LiteralPath 'HKCU:\Control Panel\International\User Profile' -Name Languages -ErrorAction Stop).Languages } catch { $null }
    foreach ($Candidate in @($env:FLOWSLATE_LANGUAGE) + @($UserLanguages) + @([Globalization.CultureInfo]::CurrentUICulture.Name, [Globalization.CultureInfo]::CurrentCulture.Name)) {
        if ($null -eq $Candidate) { continue }
        $Code = ([string]$Candidate).Trim().Split([char]'-', [char]'_')[0].ToLowerInvariant()
        if ($Code -in @('ja', 'th', 'en')) { $Language = $Code; break }
    }
    if (-not $Language) { $Language = 'ja' }
}
$Root = Split-Path -Parent $PSScriptRoot
$Messages = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'launcher-messages.json') -Raw -Encoding UTF8 | ConvertFrom-Json).$Language
$Pins = Get-Content -LiteralPath (Join-Path $Root 'runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($Pins.node -notmatch '^22\.\d+\.\d+$' -or $Pins.azureCli -notmatch '^2\.\d+\.\d+$') { throw $Messages.incomplete }
$Architecture = [string]$env:PROCESSOR_ARCHITEW6432
if (-not $Architecture) { $Architecture = [string]$env:PROCESSOR_ARCHITECTURE }
switch ($Architecture.ToUpperInvariant()) {
    'AMD64' { $Arch = 'x64' }
    'ARM64' { $Arch = 'arm64' }
    default { throw $Messages.unsupported }
}
$Runtime = Join-Path $Root '.runtime'
try { New-Item -ItemType Directory -Path $Runtime -Force | Out-Null } catch { throw $Messages.writable }
$env:AZURE_CORE_COLLECT_TELEMETRY = 'false'
$env:AZURE_CORE_ENABLE_BROKER_ON_WINDOWS = 'false'
$env:AZURE_CORE_LOGIN_EXPERIENCE_V2 = 'off'
$env:AZURE_LOGGING_ENABLE_LOG_FILE = 'false'
$env:PYTHONIOENCODING = 'utf-8'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
Add-Type -AssemblyName System.IO.Compression.FileSystem

function Download([string]$Uri, [string]$Destination) {
    Write-Host ($Messages.download -f $Uri)
    # Invoke-WebRequest reads [ ] in -OutFile as wildcards and accepts a cut-off body.
    $Client = New-Object Net.WebClient
    try {
        $Client.Headers['User-Agent'] = 'FlowSlate'
        $Client.DownloadFile($Uri, $Destination)
        $Length = $Client.ResponseHeaders['Content-Length']
        if ($Length -and (Get-Item -LiteralPath $Destination).Length -ne [long]$Length) { throw 'The download was cut off.' }
    } catch { throw $Messages.downloadFailed } finally { $Client.Dispose() }
}
function Install-Node {
    $Name = "node-v$($Pins.node)-win-$Arch"
    $Target = Join-Path $Runtime $Name
    $Exe = Join-Path $Target 'node.exe'
    if ((Test-Path -LiteralPath $Exe) -and (Test-Path -LiteralPath (Join-Path $Target '.complete'))) { return $Exe }
    Write-Host $Messages.preparing
    $Temp = Join-Path $Runtime ([Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $Temp | Out-Null
    try {
        $Zip = Join-Path $Temp 'node.zip'
        $Base = "https://nodejs.org/dist/v$($Pins.node)"
        Download "$Base/$Name.zip" $Zip
        Download "$Base/SHASUMS256.txt" (Join-Path $Temp 'SHASUMS256.txt')
        $Pattern = '^([a-fA-F0-9]{64})\s+' + [Regex]::Escape("$Name.zip") + '$'
        $Line = @(Get-Content -LiteralPath (Join-Path $Temp 'SHASUMS256.txt') | Where-Object { $_ -match $Pattern })
        if ($Line.Count -ne 1) { throw $Messages.nodeIntegrity }
        $Expected = [Regex]::Match($Line[0], $Pattern).Groups[1].Value
        if ((Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash -ne $Expected) { throw $Messages.nodeIntegrity }
        [IO.Compression.ZipFile]::ExtractToDirectory($Zip, (Join-Path $Temp 'expanded'))
        $Expanded = Join-Path (Join-Path $Temp 'expanded') $Name
        $PreviousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $Version = & (Join-Path $Expanded 'node.exe') --version 2>$null
            $NativeExit = $LASTEXITCODE
        } finally { $ErrorActionPreference = $PreviousErrorAction }
        if ($NativeExit -ne 0 -or $Version.Trim() -ne "v$($Pins.node)") { throw $Messages.nodeIntegrity }
        Set-Content -LiteralPath (Join-Path $Expanded '.complete') -Value $Expected -Encoding ASCII
        if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
        Move-Item -LiteralPath $Expanded -Destination $Target
    } finally { if (Test-Path -LiteralPath $Temp) { Remove-Item -LiteralPath $Temp -Recurse -Force } }
    return $Exe
}
function Install-AzureCli {
    $Target = Join-Path $Runtime "azure-cli-$($Pins.azureCli)"
    $Cmd = Join-Path $Target 'bin\az.cmd'
    if ((Test-Path -LiteralPath $Cmd) -and (Test-Path -LiteralPath (Join-Path $Target '.complete'))) { return $Cmd }
    $Temp = Join-Path $Runtime ([Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $Temp | Out-Null
    try {
        $Zip = Join-Path $Temp 'azure-cli.zip'
        Download "https://azcliprod.blob.core.windows.net/zip/azure-cli-$($Pins.azureCli)-x64.zip" $Zip
        $Expanded = Join-Path $Temp 'expanded'
        [IO.Compression.ZipFile]::ExtractToDirectory($Zip, $Expanded)
        $Launch = Join-Path $Expanded 'bin\az.cmd'
        if (-not (Test-Path -LiteralPath $Launch)) { throw $Messages.cliIntegrity }
        Write-Host $Messages.verify
        $HostExe = Join-Path $Expanded 'python.exe'
        if (-not (Test-Path -LiteralPath $HostExe)) { throw $Messages.cliIntegrity }
        $Signature = Get-AuthenticodeSignature -LiteralPath $HostExe
        $Certificate = $Signature.SignerCertificate
        if ([string]$Signature.Status -ne 'Valid' -or -not $Certificate -or
            ($Certificate.Subject -notmatch 'Microsoft' -and $Certificate.Issuer -notmatch 'Microsoft')) { throw $Messages.cliIntegrity }
        $PreviousErrorAction = $ErrorActionPreference
        try {
            $ErrorActionPreference = 'Continue'
            $Output = & $Launch version --output json 2>$null
            $NativeExit = $LASTEXITCODE
        } finally { $ErrorActionPreference = $PreviousErrorAction }
        if ($NativeExit -ne 0) { throw $Messages.cliIntegrity }
        $Version = ($Output -join "`n" | ConvertFrom-Json).'azure-cli'
        if ($Version -ne $Pins.azureCli) { throw $Messages.cliIntegrity }
        Set-Content -LiteralPath (Join-Path $Expanded '.complete') -Value (Get-FileHash -LiteralPath $Zip -Algorithm SHA256).Hash -Encoding ASCII
        if (Test-Path -LiteralPath $Target) { Remove-Item -LiteralPath $Target -Recurse -Force }
        Move-Item -LiteralPath $Expanded -Destination $Target
    } finally { if (Test-Path -LiteralPath $Temp) { Remove-Item -LiteralPath $Temp -Recurse -Force } }
    return $Cmd
}
$PreviousModulePath = $env:PSModulePath
try {
    if ($PSVersionTable.PSEdition -ne 'Core' -and $env:SystemRoot) {
        $env:PSModulePath = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\Modules'
    }
    @{ node = (Install-Node); az = (Install-AzureCli) }
} finally {
    $env:PSModulePath = $PreviousModulePath
}

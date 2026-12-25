import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

test('Windows ZIP checker restores inherited environment after a staged failure', {
  skip: process.platform !== 'win32',
}, async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'FlowSlate env fixture '));
  try {
    const app = path.join(directory, 'fixture');
    await mkdir(path.join(app, 'scripts'), { recursive: true });
    const pins = JSON.parse(await readFile('runtime.json', 'utf8'));
    assert.match(pins.node, /^22\.\d+\.\d+$/);
    assert.match(pins.azureCli, /^2\.\d+\.\d+$/);
    const cmd = [
      '@echo off',
      'cd /d "%~dp0"',
      `mkdir ".runtime\\node-v${pins.node}-win-x64"`,
      `type nul > ".runtime\\node-v${pins.node}-win-x64\\node.exe"`,
      `mkdir ".runtime\\azure-cli-${pins.azureCli}\\bin"`,
      `type nul > ".runtime\\azure-cli-${pins.azureCli}\\bin\\az.cmd"`,
      'exit /b 0',
      '',
    ].join('\r\n');
    await writeFile(path.join(app, 'Start FlowSlate.cmd'), cmd, 'ascii');
    await writeFile(
      path.join(app, 'scripts', 'run-az.ps1'),
      `\ufeffWrite-Output '{"azure-cli":"${pins.azureCli}"}'\r\nexit 0\r\n`,
    );
    await writeFile(
      path.join(app, 'scripts', 'ensure-tools.ps1'),
      `\ufeff$env:PYTHONIOENCODING = 'fixture-modified'\r\n$root = Split-Path -Parent $PSScriptRoot\r\n@{ node = (Join-Path $root '.runtime/node-v${pins.node}-win-x64/node.exe'); az = (Join-Path $root '.runtime/azure-cli-${pins.azureCli}/bin/az.cmd') }\r\n`,
    );
    await writeFile(path.join(app, 'scripts', 'start.ps1'), '\ufeffexit 2\r\n');
    const archive = path.join(directory, 'fixture.zip');
    const shellArgs = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass'];
    const modulePath = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/Modules');
    const compressed = spawnSync(
      'powershell.exe',
      [
        ...shellArgs,
        '-Command',
        // PowerShell's progress display can wait for a minute without a console.
        "$ProgressPreference = 'SilentlyContinue'; Compress-Archive -LiteralPath $env:FLOWSLATE_FIXTURE_APP -DestinationPath $env:FLOWSLATE_FIXTURE_ZIP",
      ],
      {
        env: {
          ...process.env,
          PSModulePath: modulePath,
          FLOWSLATE_FIXTURE_APP: app,
          FLOWSLATE_FIXTURE_ZIP: archive,
        },
        encoding: 'utf8',
        timeout: 30000,
      },
    );
    assert.equal(compressed.status, 0, compressed.stderr);
    const harness = path.join(directory, 'harness.ps1');
    const script = `
$global:ProgressPreference = 'SilentlyContinue'
[Environment]::SetEnvironmentVariable('AZURE_CONFIG_DIR', $null, 'Process')
[Environment]::SetEnvironmentVariable('FLOWSLATE_AZ_ARGS', $null, 'Process')
[Environment]::SetEnvironmentVariable('FLOWSLATE_PORT', $null, 'Process')
[Environment]::SetEnvironmentVariable('FLOWSLATE_AZ', 'original-az', 'Process')
[Environment]::SetEnvironmentVariable('FLOWSLATE_OPEN_BROWSER', 'original-browser', 'Process')
[Environment]::SetEnvironmentVariable('AZURE_CORE_COLLECT_TELEMETRY', 'original-telemetry', 'Process')
[Environment]::SetEnvironmentVariable('AZURE_CORE_ENABLE_BROKER_ON_WINDOWS', $null, 'Process')
[Environment]::SetEnvironmentVariable('AZURE_CORE_LOGIN_EXPERIENCE_V2', 'original-login', 'Process')
[Environment]::SetEnvironmentVariable('AZURE_LOGGING_ENABLE_LOG_FILE', 'original-log', 'Process')
[Environment]::SetEnvironmentVariable('PYTHONIOENCODING', 'original-encoding', 'Process')
$failure = ''
try { & $env:FLOWSLATE_CHECK_SCRIPT -Archive $env:FLOWSLATE_FIXTURE_ZIP } catch { $failure = $_.Exception.Message }
$result = [ordered]@{ failure = $failure }
foreach ($name in @('AZURE_CONFIG_DIR', 'FLOWSLATE_AZ_ARGS', 'FLOWSLATE_PORT', 'FLOWSLATE_AZ', 'FLOWSLATE_OPEN_BROWSER', 'AZURE_CORE_COLLECT_TELEMETRY', 'AZURE_CORE_ENABLE_BROKER_ON_WINDOWS', 'AZURE_CORE_LOGIN_EXPERIENCE_V2', 'AZURE_LOGGING_ENABLE_LOG_FILE', 'PYTHONIOENCODING')) { $result[$name] = [Environment]::GetEnvironmentVariable($name, 'Process') }
Write-Output ('ENV_RESULT=' + ($result | ConvertTo-Json -Compress))
`;
    await writeFile(harness, `\ufeff${script.replace(/\r?\n/g, '\r\n')}`);
    const run = spawnSync('powershell.exe', [...shellArgs, '-File', harness], {
      env: {
        ...process.env,
        PSModulePath: modulePath,
        FLOWSLATE_CHECK_SCRIPT: path.resolve('scripts/windows-check.ps1'),
        FLOWSLATE_FIXTURE_ZIP: archive,
      },
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(run.status, 0, run.stderr);
    const line = run.stdout.split(/\r?\n/).find((item) => item.startsWith('ENV_RESULT='));
    assert.ok(line, 'fixture must report the environment after the checker returns');
    const result = JSON.parse(line.slice('ENV_RESULT='.length));
    assert.match(result.failure, /^Installed launcher exited:/);
    delete result.failure;
    assert.deepEqual(result, {
      AZURE_CONFIG_DIR: null,
      FLOWSLATE_AZ_ARGS: null,
      FLOWSLATE_PORT: null,
      FLOWSLATE_AZ: 'original-az',
      FLOWSLATE_OPEN_BROWSER: 'original-browser',
      AZURE_CORE_COLLECT_TELEMETRY: 'original-telemetry',
      AZURE_CORE_ENABLE_BROKER_ON_WINDOWS: null,
      AZURE_CORE_LOGIN_EXPERIENCE_V2: 'original-login',
      AZURE_LOGGING_ENABLE_LOG_FILE: 'original-log',
      PYTHONIOENCODING: 'original-encoding',
    });
  } finally {
    assert.ok(path.resolve(directory).startsWith(`${path.resolve(tmpdir())}${path.sep}`));
    await rm(directory, { recursive: true, force: true });
  }
});

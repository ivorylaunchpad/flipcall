# FlipCall keeper -> VPS (199.217.98.130). Run from PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\KEEPER-TO-VPS.ps1
# Sends only what the keeper needs (no npm on the server: web3.js comes as one bundled file),
# installs a small capped systemd service "flipcall-keeper", and starts it.
# Uses only 2 connections (one scp, one ssh), because the server blocks many quick SSH logins for a while.
# The devnet keeper wallet file is sent too (DEVNET ONLY, no real money). Nothing else on the server is touched.
$ErrorActionPreference = 'Stop'
$Server = 'root@199.217.98.130'
$Dir = '/opt/flipcall-keeper'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$files = @('keeper/keeper.js', 'keeper/web3.js', 'keeper/config.json', 'keeper/keeper-devnet.json', 'live/flipcall.js', 'vendor/web3.iife.min.js')
foreach ($f in $files) { if (-not (Test-Path $f)) { throw "missing $f" } }

$unit = @"
[Unit]
Description=FlipCall devnet keeper (opens, locks and settles markets)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$Dir
ExecStart=/usr/bin/env node --no-warnings --max-old-space-size=64 keeper/keeper.js
Restart=always
RestartSec=10
MemoryMax=120M
CPUQuota=20%
Nice=10
OOMScoreAdjust=800
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
"@
$tmpDir = Join-Path $env:TEMP 'flipcall-keeper-upload'
if (Test-Path $tmpDir) { Remove-Item -Recurse -Force $tmpDir }
New-Item -ItemType Directory $tmpDir | Out-Null
[IO.File]::WriteAllText((Join-Path $tmpDir 'flipcall-keeper.service'), $unit.Replace("`r`n", "`n"))
tar -cf (Join-Path $tmpDir 'keeper.tar') @files
if ($LASTEXITCODE -ne 0) { throw 'tar failed' }

Write-Host 'Sending files (1 connection)...'
scp -q -o ConnectTimeout=20 (Join-Path $tmpDir 'keeper.tar') (Join-Path $tmpDir 'flipcall-keeper.service') "${Server}:/tmp/"
if ($LASTEXITCODE -ne 0) { throw 'scp failed (the server may be blocking SSH for a while after many logins; wait and run again)' }

Write-Host 'Installing and starting (1 connection)...'
$remote = "set -e; mkdir -p $Dir; tar -xf /tmp/keeper.tar -C $Dir; rm /tmp/keeper.tar; chmod 600 $Dir/keeper/keeper-devnet.json; " +
          "mv /tmp/flipcall-keeper.service /etc/systemd/system/; systemctl daemon-reload; systemctl enable flipcall-keeper; systemctl restart flipcall-keeper; " +
          "sleep 12; systemctl is-active flipcall-keeper; journalctl -u flipcall-keeper -n 8 --no-pager; free -m | head -2"
ssh -o ConnectTimeout=20 $Server $remote
if ($LASTEXITCODE -ne 0) { throw 'remote install failed' }
Remove-Item -Recurse -Force $tmpDir
Write-Host ''
Write-Host 'DONE if it says "active" and shows keeper lines.'
Write-Host 'Stop the laptop keeper after this, so only one keeper runs (two would only waste devnet SOL on duplicate tries).'
Write-Host 'Logs later:  ssh root@199.217.98.130 journalctl -u flipcall-keeper -n 50'

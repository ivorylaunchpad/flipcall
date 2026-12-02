# FlipCall keeper -> VPS (199.217.98.130). Run from PowerShell:
#   powershell -ExecutionPolicy Bypass -File deploy\KEEPER-TO-VPS.ps1
# Sends only what the keeper needs (no npm on the server: web3.js comes as one bundled file),
# installs a small capped systemd service "flipcall-keeper", and starts it.
# The devnet keeper wallet file is sent too (DEVNET ONLY, no real money). Nothing else on the server is touched.
$ErrorActionPreference = 'Stop'
$Server = 'root@199.217.98.130'
$Dir = '/opt/flipcall-keeper'
$Root = Split-Path -Parent $PSScriptRoot
Set-Location $Root

$files = @('keeper/keeper.js', 'keeper/web3.js', 'keeper/config.json', 'keeper/keeper-devnet.json', 'live/flipcall.js', 'vendor/web3.iife.min.js')
foreach ($f in $files) { if (-not (Test-Path $f)) { throw "missing $f" } }

Write-Host 'Checking the server (node version, free memory)...'
ssh -o BatchMode=yes $Server "node -v; free -m | head -2; mkdir -p $Dir/keeper $Dir/live $Dir/vendor"

Write-Host 'Sending files...'
foreach ($f in $files) { scp -q $f "${Server}:$Dir/$f" }
ssh $Server "chmod 600 $Dir/keeper/keeper-devnet.json"

$unit = @"
[Unit]
Description=FlipCall devnet keeper (opens, locks and settles markets)
After=network-online.target
Wants=network-online.target

[Service]
WorkingDirectory=$Dir
ExecStart=/usr/bin/env node --no-warnings keeper/keeper.js
Restart=always
RestartSec=10
MemoryMax=150M
CPUQuota=20%
Nice=10
OOMScoreAdjust=800
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
"@
$tmp = Join-Path $env:TEMP 'flipcall-keeper.service'
[IO.File]::WriteAllText($tmp, $unit.Replace("`r`n", "`n"))
scp -q $tmp "${Server}:/etc/systemd/system/flipcall-keeper.service"

Write-Host 'Starting the service...'
ssh $Server "systemctl daemon-reload && systemctl enable --now flipcall-keeper && sleep 8 && systemctl is-active flipcall-keeper && journalctl -u flipcall-keeper -n 8 --no-pager"
Write-Host ''
Write-Host 'DONE if it says "active" and shows a "keeper ... balance" line.'
Write-Host 'Stop the laptop keeper after this, so only one keeper runs (two would only waste devnet SOL on duplicate tries).'
Write-Host 'Logs later:  ssh root@199.217.98.130 journalctl -u flipcall-keeper -n 50'

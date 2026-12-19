# Starts Sendas so phones and other devices on your network can reach it.
# Usage: powershell -ExecutionPolicy Bypass -File start-lan.ps1 [-Port 3000]
param([int]$Port = 3000)
Set-Location $PSScriptRoot
$env:HOST = '0.0.0.0'
$env:PORT = "$Port"
$ips = Get-NetIPAddress -AddressFamily IPv4 |
  Where-Object { $_.IPAddress -notlike '127.*' -and $_.IPAddress -notlike '169.254.*' -and $_.PrefixOrigin -ne 'WellKnown' } |
  Select-Object -ExpandProperty IPAddress
Write-Host "Sendas will be reachable at:" -ForegroundColor Green
$ips | ForEach-Object { Write-Host "  http://${_}:$Port" }
node server/index.js

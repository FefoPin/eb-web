# Saves the Notion integration token in the encrypted store, without showing it.
$ErrorActionPreference = "Stop"
$env:NODE_USE_SYSTEM_CA = "1"
Write-Host ""
Write-Host "Cole o token do Notion (Internal Integration Secret) e aperte Enter."
Write-Host "Ele NAO aparece na tela e fica guardado criptografado neste PC."
$secure = Read-Host "Token" -AsSecureString
$plain = [System.Net.NetworkCredential]::new("", $secure).Password
$plain | node (Join-Path $PSScriptRoot "set_notion_token.js")
$plain = $null

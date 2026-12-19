<#
    run_daily_brief.ps1

    Writes the analyst routine notes into 20_Trabalho/Briefings (tools/daily_brief.js).
      -Kind morning   the day's briefing, and last week's personal summary once (07:45 task)
      -Kind evening   tomorrow's daily draft, plus the weekly status on Fri/Sat/Sun, and
                      documentation drafts for recent refinement meetings (18:00 task)
    Then mirrors to Notion when it is set up, so the phone sees the new notes.
#>

param([ValidateSet("morning", "evening")][string]$Kind = "morning")

$ErrorActionPreference = "Continue"
# Scheduled tasks do not inherit the launcher's environment; the Notion step
# needs the Windows trust store behind a TLS-inspecting proxy.
$env:NODE_USE_SYSTEM_CA = "1"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$root = Split-Path -Parent $PSScriptRoot
$node = Join-Path $env:USERPROFILE ".openclaw-runtime\node-v24.16.0-win-x64\node.exe"
if (-not (Test-Path $node)) { $node = "node" }
$logDir = Join-Path $env:USERPROFILE ".openclaw\logs"
$logFile = Join-Path $logDir "daily-brief.log"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null
$brief = Join-Path $root "tools\daily_brief.js"

function Invoke-Brief([string[]]$what) {
    & $node $brief @what 2>&1 | ForEach-Object { "$_" } | Add-Content -Path $logFile -Encoding UTF8
    Add-Content -Path $logFile -Value "$($what -join ' ') exit=$LASTEXITCODE" -Encoding UTF8
}

Add-Content -Path $logFile -Value "=== $(Get-Date -Format o) $Kind start ===" -Encoding UTF8
if ($Kind -eq "morning") {
    Invoke-Brief "morning"
    # The week outside work that just ended, into 10_Pessoal/Resumos_Semanais.
    # Every morning, but written once: a Monday the PC was off is caught up on
    # Tuesday instead of skipped.
    Invoke-Brief "personal", "--if-missing"
} else {
    Invoke-Brief "standup"
    if ((Get-Date).DayOfWeek -in @("Friday", "Saturday", "Sunday")) { Invoke-Brief "weekly" }
    # Documentation drafts for the refinement/planning meetings of the last
    # days that have none yet (mobile meetings never pass through the stop hook).
    & $node (Join-Path $root "tools\meeting_doc_draft.js") scan --days 3 2>&1 | ForEach-Object { "$_" } | Add-Content -Path $logFile -Encoding UTF8
    Add-Content -Path $logFile -Value "doc-draft scan exit=$LASTEXITCODE" -Encoding UTF8
}
# Exits quietly when Notion is not configured yet.
& $node (Join-Path $root "tools\notion_sync.js") run 2>&1 | ForEach-Object { "$_" } | Add-Content -Path $logFile -Encoding UTF8
Add-Content -Path $logFile -Value "=== $(Get-Date -Format o) $Kind end ===" -Encoding UTF8

<#
    install_daily_brief_tasks.ps1

    Registers two Windows Scheduled Tasks (weekdays, only while the PC is on,
    caught up at the next start when it was off):
      EvenBrainMorningBrief  07:45  the day's briefing
      EvenBrainDailyDraft    18:00  tomorrow's daily draft (+ weekly status on Friday)
    Idempotent.

    Install:   powershell -NoProfile -ExecutionPolicy Bypass -File tools\install_daily_brief_tasks.ps1
    Uninstall: powershell -NoProfile -ExecutionPolicy Bypass -File tools\install_daily_brief_tasks.ps1 -Uninstall
#>

param([switch]$Uninstall)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$script = Join-Path $root "tools\run_daily_brief.ps1"
$tasks = @(
    @{ Name = "EvenBrainMorningBrief"; Kind = "morning"; At = "07:45"; Description = "Even Brain: the day's briefing (meetings with their last occurrence, due actions, who to chase)." },
    @{ Name = "EvenBrainDailyDraft"; Kind = "evening"; At = "18:00"; Description = "Even Brain: draft of tomorrow's daily, and the weekly status on Friday." }
)

if ($Uninstall) {
    foreach ($task in $tasks) {
        if (Get-ScheduledTask -TaskName $task.Name -ErrorAction SilentlyContinue) {
            Unregister-ScheduledTask -TaskName $task.Name -Confirm:$false
            Write-Host "Removed scheduled task '$($task.Name)'."
        }
    }
    return
}

if (-not (Test-Path $script)) { throw "Runner not found: $script" }

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -StartWhenAvailable -DontStopOnIdleEnd -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited

foreach ($task in $tasks) {
    $action = New-ScheduledTaskAction -Execute "powershell.exe" `
        -Argument ("-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File `"{0}`" -Kind {1}" -f $script, $task.Kind)
    $trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday, Tuesday, Wednesday, Thursday, Friday -At $task.At
    Register-ScheduledTask -TaskName $task.Name -Action $action -Trigger $trigger `
        -Settings $settings -Principal $principal -Force `
        -Description $task.Description -ErrorAction Stop | Out-Null
    Write-Host "Installed scheduled task '$($task.Name)' - weekdays at $($task.At)."
}
Write-Host "Notes land in 20_Trabalho\Briefings. Log: %USERPROFILE%\.openclaw\logs\daily-brief.log"

# 注册 AntiEntropyOps 为当前用户的 Windows 登录自启任务（脱离 Antigravity 会话独立常驻，无需管理员权限）
$ErrorActionPreference = 'Stop'
$taskName = 'AntiEntropyOpsDaemon'
$nodePath = (Get-Command node).Source
$vbsPath = 'f:\W\AAA\AntiEntropyOps\src\launch-hidden.vbs'

# 确保 launch-hidden.vbs 使用当前真实的 node.exe 绝对路径
$vbsContent = @"
' Silent launcher for AntiEntropyOps (no console window flash on Windows logon)
Set WshShell = CreateObject("WScript.Shell")
WshShell.CurrentDirectory = "f:\W\AAA\AntiEntropyOps"
WshShell.Run """$nodePath"" ""f:\W\AAA\AntiEntropyOps\src\server.mjs""", 0, False
"@
Set-Content -Path $vbsPath -Value $vbsContent -Encoding ASCII

$action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "`"$vbsPath`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Output "REGISTERED_TASK: $taskName (Node=$nodePath)"

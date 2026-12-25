# 构建发布版：release/任务单工具/
# 数据安全原则：data 备份放在 release 目录外、按时间戳保留最近 3 份；
# 只有备份成功后才重建目录；任何一步失败，备份都完好可用。
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$rel = Join-Path $root 'release\TaskSheet'
$backupRoot = Join-Path $root '.data-backups'

Write-Host '[0/5] 停止正在运行的服务（如有）...'
$listeners = (netstat -ano | Select-String ':3123.*LISTENING') -replace '.*\s(\d+)\s*$', '$1'
foreach ($p in $listeners) { taskkill /PID $p /F 2>&1 | Out-Null }
Get-Process TaskSheet, 任务单工具 -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
if ($listeners) { Start-Sleep -Seconds 1 }

Write-Host '[1/5] 备份用户数据（API Key、任务单）...'
if (Test-Path (Join-Path $rel 'data')) {
  New-Item -ItemType Directory -Force -Path $backupRoot | Out-Null
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $dataBackup = Join-Path $backupRoot ("data-" + $stamp)
  Copy-Item -Recurse -Force (Join-Path $rel 'data') $dataBackup
  Write-Host "  已备份到 $dataBackup"
  # 只保留最近 3 份备份
  Get-ChildItem $backupRoot -Directory | Sort-Object Name -Descending | Select-Object -Skip 3 |
    ForEach-Object { Remove-Item -Recurse -Force $_.FullName }
  $script:dataBackup = $dataBackup
} else {
  # data 不存在时回退到最近一份历史备份，避免连环丢失
  $script:dataBackup = $null
  if (Test-Path $backupRoot) {
    $latest = Get-ChildItem $backupRoot -Directory | Sort-Object Name -Descending | Select-Object -First 1
    if ($latest) {
      $script:dataBackup = $latest.FullName
      Write-Host "  当前无 data，回退使用最近备份 $($latest.Name)"
    }
  }
  if (-not $script:dataBackup) { Write-Host '  （没有可备份/恢复的用户数据）' }
}

Write-Host '[2/5] 重建产物目录...'
if (Test-Path $rel) { Remove-Item -Recurse -Force $rel }
New-Item -ItemType Directory -Force -Path $rel | Out-Null

Write-Host '[3/5] 复制服务端、前端与依赖...'
Copy-Item -Recurse -Force (Join-Path $root 'server') (Join-Path $rel 'server')
Copy-Item -Recurse -Force (Join-Path $root 'public') (Join-Path $rel 'public')
Copy-Item -Force (Join-Path $root 'requirements.txt') (Join-Path $rel 'requirements.txt')
$pyCandidates = @(
  (Join-Path $root '.tools\python'),
  (Join-Path $root '..\.tools\python')
) | Where-Object { Test-Path (Join-Path $_ 'python.exe') }
if (-not $pyCandidates) { throw '未找到便携 Python（.tools\python\python.exe）' }
Copy-Item -Recurse -Force @($pyCandidates)[0] (Join-Path $rel 'python')

Write-Host '[4/5] 编译启动器、写停止脚本...'
$csc = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) { $csc = "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe" }
if (-not (Test-Path $csc)) { throw '未找到 .NET Framework 编译器 csc.exe' }
& $csc /nologo /target:winexe /out:"$rel\TaskSheet.exe" /r:System.dll /r:System.Windows.Forms.dll /r:System.Drawing.dll (Join-Path $root 'launcher\Launcher.cs')
if ($LASTEXITCODE -ne 0) { throw '启动器编译失败' }

# 批处理必须用 CRLF 行尾
$stopBat = "@echo off`r`nchcp 65001 >nul`r`nrem 停止任务单工具的后台服务（按 3123 端口找到进程并结束）`r`nset `"FOUND=`"`r`nfor /f `"tokens=5`" %%a in ('netstat -ano ^| findstr :3123 ^| findstr LISTENING') do (`r`n  taskkill /PID %%a /F >nul 2>&1 && set `"FOUND=1`"`r`n)`r`nif defined FOUND (`r`n  echo 服务已停止。`r`n) else (`r`n  echo 没有正在运行的任务单服务。`r`n)`r`npause`r`n"
[System.IO.File]::WriteAllText((Join-Path $rel '停止工具.bat'), $stopBat, [System.Text.UTF8Encoding]::new($false))

Copy-Item -Force (Join-Path $root 'docs\使用说明.md') (Join-Path $rel '使用说明.md')

if ($script:dataBackup) {
  Write-Host '[4.5/5] 恢复用户数据（API Key、任务单原样保留）...'
  Copy-Item -Recurse -Force $script:dataBackup (Join-Path $rel 'data')
}

Write-Host '[5/5] 完成'
Write-Host "  产物目录：$rel"
Write-Host '  双击 TaskSheet.exe 即可使用（配置与历史任务单已保留）'

#requires -Version 7.0
# Windows 本机实验一次只启动一组，失败后停止后续调度。
param(
    [ValidateSet('stack','channels','custody','custody-real','archive','quorum','watchdog','regions','failover','acme','resilience')]
    [string[]] $Tests = @('custody-real','archive','quorum','watchdog','regions','failover','acme','resilience')
)
$ErrorActionPreference = 'Stop'
$mutex = [Threading.Mutex]::new($false, 'Local\AcctHubSerialLab')
$locked = $false
$previous = @{}
Push-Location (Join-Path $PSScriptRoot '../..')
try {
    try { $locked = $mutex.WaitOne(0) }
    catch [Threading.AbandonedMutexException] { $locked = $true }
    if (!$locked) { throw '当前登录会话已有串行实验正在执行' }
    $limits = @{ GOMAXPROCS='2'; GOMEMLIMIT='128MiB'; RAYON_NUM_THREADS='2'; ACCT_LAB_SERIAL='1' }
    foreach ($key in $limits.Keys) {
        $previous[$key] = [Environment]::GetEnvironmentVariable($key)
        [Environment]::SetEnvironmentVariable($key, $limits[$key])
    }
    foreach ($test in $Tests) {
        # 容器退出与宿主机回收内存之间有延迟，等余量恢复再启动下一组。
        $deadline = [DateTime]::UtcNow.AddMinutes(3)
        while ($true) {
            $os = Get-CimInstance Win32_OperatingSystem
            $physical = [math]::Floor($os.FreePhysicalMemory / 1024)
            $virtual = [math]::Floor($os.FreeVirtualMemory / 1024)
            Write-Host "准备执行 $test，可用物理内存 $physical MiB，可用虚拟内存 $virtual MiB"
            if ($physical -ge 5120 -and $virtual -ge 8192) { break }
            if ([DateTime]::UtcNow -ge $deadline) { throw '可用内存不足，暂停实验' }
            Start-Sleep -Seconds 10
        }
        if ($test -eq 'resilience') { node scripts/resilience.ts 90 }
        else {
            docker info --format '{{.ServerVersion}}'
            if ($LASTEXITCODE) { throw 'Docker 引擎未就绪' }
            pnpm run "test:$test"
        }
        if ($LASTEXITCODE) { throw "实验 $test 未通过，后续实验未执行" }
        Write-Host "已通过 $test"
    }
} finally {
    foreach ($key in $previous.Keys) {
        if ($null -eq $previous[$key]) { Remove-Item -LiteralPath "Env:$key" -ErrorAction SilentlyContinue }
        else { [Environment]::SetEnvironmentVariable($key, $previous[$key]) }
    }
    if ($locked) { $mutex.ReleaseMutex() }
    $mutex.Dispose()
    Pop-Location
}

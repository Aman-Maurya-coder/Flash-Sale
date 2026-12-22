param(
    [int]$TotalOrders = 10000,
    [string]$Item = "cup",
    [string]$UserId = "1",
    [string]$PgUser = "admin",
    [string]$PgDb = "flashsale",
    [int]$TimeoutSec = 60
)

$ErrorActionPreference = "Stop"

$matrix = @(
    @{ Workers = 1; Batch = 100 },
    @{ Workers = 2; Batch = 100 },
    @{ Workers = 1; Batch = 250 },
    @{ Workers = 2; Batch = 250 }
)

Write-Host "Make sure no other 'node worker.js' processes are running!" -ForegroundColor Yellow

$results = @()

try {
    foreach ($run in $matrix) {
        $label = "$($run.Workers)w / COUNT $($run.Batch)"
        Write-Host "`n=== Running $label ($TotalOrders orders) ===" -ForegroundColor Cyan

        # 1. Reset Postgres + Valkey + consumer group
        docker exec flashsale_pg psql -U $PgUser -d $PgDb -v ON_ERROR_STOP=1 -c "TRUNCATE orders RESTART IDENTITY; UPDATE items SET quantity = $TotalOrders WHERE item = '$Item';" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw "Postgres reset failed. Check PgDb ($PgDb) and PgUser ($PgUser)." }

        docker exec flashsale_valkey valkey-cli FLUSHALL | Out-Null
        docker exec flashsale_valkey valkey-cli XGROUP CREATE orders:stream order-workers 0 MKSTREAM | Out-Null

        # 2. Pre-spawn workers on the EMPTY stream so they race simultaneously
        $env:BATCH_SIZE = [string]$run.Batch
        $procs = @()
        $errLogs = @()

        try {
            for ($i = 1; $i -le $run.Workers; $i++) {
                $outLog = Join-Path $env:TEMP "flashsale-bench-w$i.out.log"
                $errLog = Join-Path $env:TEMP "flashsale-bench-w$i.err.log"
                Remove-Item $outLog, $errLog -ErrorAction SilentlyContinue
                $errLogs += $errLog

                $procs += Start-Process -FilePath "node" `
                    -ArgumentList "--env-file=.env", "worker.js" `
                    -WorkingDirectory (Get-Location) `
                    -WindowStyle Hidden `
                    -RedirectStandardOutput $outLog `
                    -RedirectStandardError $errLog `
                    -PassThru
            }

            # Wait until all workers have connected and called XREADGROUP
            $readyDeadline = (Get-Date).AddSeconds(15)
            do {
                Start-Sleep -Milliseconds 150
                for ($j = 0; $j -lt $procs.Count; $j++) {
                    if ($procs[$j].HasExited) {
                        $errText = if (Test-Path $errLogs[$j]) { Get-Content $errLogs[$j] -Raw } else { "(no stderr)" }
                        throw "Worker exited early:`n$errText"
                    }
                }
                $info = docker exec flashsale_valkey valkey-cli --raw XINFO CONSUMERS orders:stream order-workers
                $registered = @($info | Where-Object { $_ -eq "name" }).Count
            } while ($registered -lt $run.Workers -and (Get-Date) -lt $readyDeadline)

            if ($registered -lt $run.Workers) {
                throw "Only $registered/$($run.Workers) workers registered in order-workers."
            }

            # 3. Pipeline-fill orders to wake all blocked workers at once
            $sw = [System.Diagnostics.Stopwatch]::StartNew()
            node --input-type=module -e "import { valkey } from './valkey.js'; const pipe = valkey.pipeline(); for (let i = 1; i <= $TotalOrders; i++) pipe.xadd('orders:stream', '*', 'user_id', '$UserId', 'item', '$Item', 'idempotency_key', 'bench-' + Date.now() + '-' + i); await pipe.exec(); await valkey.quit();" | Out-Null
            if ($LASTEXITCODE -ne 0) { throw "Stream fill failed." }

            # 4. Poll until all orders land in Postgres and PEL hits 0
            $deadline = (Get-Date).AddSeconds($TimeoutSec)
            $count = 0
            $drainSec = "timeout"
            $pending = -1

            while ((Get-Date) -lt $deadline) {
                for ($j = 0; $j -lt $procs.Count; $j++) {
                    if ($procs[$j].HasExited) {
                        $errText = if (Test-Path $errLogs[$j]) { Get-Content $errLogs[$j] -Raw } else { "(no stderr)" }
                        throw "Worker crashed mid-run:`n$errText"
                    }
                }

                $statsLine = (docker exec flashsale_pg psql -U $PgUser -d $PgDb -t -A -c "SELECT COUNT(*), COALESCE(ROUND(EXTRACT(EPOCH FROM (MAX(created_at) - MIN(created_at)))::numeric, 3), 0) FROM orders;" 2>$null | Select-Object -First 1)
                if ($statsLine) {
                    $parts = $statsLine.Trim() -split '\|'
                    $count = [int]$parts[0]
                    $drainSec = $parts[1]
                }

                $pendingLine = (docker exec flashsale_valkey valkey-cli --raw XPENDING orders:stream order-workers 2>$null | Select-Object -First 1)
                if ($pendingLine -match '^\s*(\d+)') { $pending = [int]$Matches[1] }

                if ($count -ge $TotalOrders -and $pending -eq 0) { break }
                Start-Sleep -Milliseconds 150
            }
            $sw.Stop()

            # 5. Verify how many workers actually received messages
            $infoAfter = docker exec flashsale_valkey valkey-cli --raw XINFO CONSUMERS orders:stream order-workers
            $activeWorkers = 0
            for ($k = 0; $k -lt $infoAfter.Count; $k++) {
                if ($infoAfter[$k] -eq "inactive" -and ($k + 1) -lt $infoAfter.Count) {
                    if ([long]$infoAfter[$k + 1] -ge 0) { $activeWorkers++ }
                }
            }

            $dlq = [int]((docker exec flashsale_valkey valkey-cli --raw XLEN orders:dlq | Select-Object -First 1).Trim())
            $rawOps = if ($drainSec -ne "timeout" -and [double]$drainSec -gt 0) { [math]::Round($count / [double]$drainSec) } else { 0 }

            $results += [PSCustomObject]@{
                Run           = $label
                Orders        = $count
                DrainSec      = $drainSec
                FillPlusDrain = [math]::Round($sw.Elapsed.TotalSeconds, 3)
                OrdersPerSec  = $rawOps
                ActiveWorkers = "$activeWorkers/$($run.Workers)"
                Pending       = $pending
                DLQ           = $dlq
            }
        } finally {
            foreach ($p in $procs) {
                if (-not $p.HasExited) {
                    Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
                }
            }
        }
    }
} finally {
    Remove-Item Env:BATCH_SIZE -ErrorAction SilentlyContinue
}

Write-Host "`n=== Phase 6 Benchmark Summary ===" -ForegroundColor Green
$results | Format-Table -AutoSize
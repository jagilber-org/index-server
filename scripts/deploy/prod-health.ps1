param(
  [string]$Dir,
  [int]$Count = 10,
  [int]$PerCallBudgetMs = 1500,
  [int]$TimeoutMs = 15000
)
<#!
.SYNOPSIS
  Runs a post-deploy production health verification (tools/call health_check).
.DESCRIPTION
  Starts the deployed server from the given directory, performs initialize, then issues a series
  of tools/call health_check requests, measuring latency and validating responses (status 'ok').
  Fails (exit 1) if any call errors, exceeds latency budget, or times out.
.PARAMETER Dir
  Deployment directory containing dist/server/index-server.js.
.PARAMETER Count
  Number of sequential health_check calls to perform (default 10).
.PARAMETER PerCallBudgetMs
  Maximum allowed latency per call (default 1500 ms).
.PARAMETER TimeoutMs
  Overall timeout per response wait (default 3000 ms).
.EXAMPLE
  pwsh scripts/prod-health.ps1 -Dir <production-install-root> -Count 20
#>
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $Dir) {
  $localMachineRoot = Join-Path ([System.IO.Path]::GetPathRoot((Get-Location).Path)) 'mcp'
  $Dir = if ($env:DEPLOY_PROD_PATH) { $env:DEPLOY_PROD_PATH } else { Join-Path $localMachineRoot 'index-server' }
}

function Fail($msg){ Write-Host "[prod-health] FAIL: $msg" -ForegroundColor Red; exit 1 }

if(-not (Test-Path $Dir)){ Fail "Deployment directory not found: $Dir" }
$entry = Join-Path $Dir 'dist/server/index-server.js'
if(-not (Test-Path $entry)){ Fail "Missing server entry: $entry" }

Write-Host "[prod-health] Starting server from $Dir" -ForegroundColor Cyan
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.FileName = 'node'
$psi.WorkingDirectory = $Dir
$psi.Arguments = 'dist/server/index-server.js'
$psi.RedirectStandardInput  = $true
$psi.RedirectStandardOutput = $true
$psi.RedirectStandardError  = $true
$psi.UseShellExecute = $false
$psi.CreateNoWindow = $true
$proc = New-Object System.Diagnostics.Process
$proc.StartInfo = $psi
$null = $proc.Start()

$stdoutBuf = New-Object System.Collections.Concurrent.BlockingCollection[string]
$stdErrLines = [System.Collections.Concurrent.ConcurrentQueue[string]]::new()

$stdoutJob = Start-ThreadJob -ScriptBlock {
  param($proc,$bc)
  try {
    while(-not $proc.HasExited){
      $line = $proc.StandardOutput.ReadLine()
      if($null -eq $line){ break }
      if($line.Trim()){ $bc.Add($line) }
    }
  } finally { $bc.CompleteAdding() }
} -ArgumentList $proc,$stdoutBuf

$stderrJob = Start-ThreadJob -ScriptBlock {
  param($proc,$errStore)
  while(-not $proc.HasExited){
    $line = $proc.StandardError.ReadLine()
    if($null -eq $line){ break }
    if($line.Trim()){ $errStore.Enqueue($line) }
  }
} -ArgumentList $proc,$stdErrLines

function StopHealthProcess {
  try { if(-not $proc.HasExited){ $proc.Kill() | Out-Null } } catch {}
  foreach($job in @($stdoutJob, $stderrJob)) {
    try { Stop-Job -Job $job -ErrorAction SilentlyContinue } catch {}
    try { Remove-Job -Job $job -Force -ErrorAction SilentlyContinue } catch {}
  }
}

trap {
  $failure = $_
  StopHealthProcess
  Write-Host "[prod-health] FAIL: $($failure.Exception.Message)" -ForegroundColor Red
  exit 1
}

function SendJson($obj){
  $json = ($obj | ConvertTo-Json -Compress -Depth 10)
  $proc.StandardInput.WriteLine($json)
  $proc.StandardInput.Flush()
}

$sendTimes = @{}
function SendReq($id,$method,$params){
  $sendTimes[$id] = [DateTime]::UtcNow
  SendJson @{ jsonrpc='2.0'; id=$id; method=$method; params=$params }
}

Write-Host '[prod-health] Sending initialize' -ForegroundColor Gray
SendReq 1 'initialize' @{
  protocolVersion = '2025-06-18'
  capabilities = @{ tools = @{} }
  clientInfo = @{ name = 'prod-health'; version = '1.0.0' }
}

$initResponse = $null
$initDeadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
while($null -eq $initResponse) {
  if([DateTime]::UtcNow -gt $initDeadline) {
    StopHealthProcess
    Fail 'Timed out waiting for initialize response'
  }
  $line = $null
  if($stdoutBuf.TryTake([ref]$line, 250)) {
    try {
      $response = $line | ConvertFrom-Json -Depth 12
    } catch {
      Write-Host "[prod-health] Non-JSON line: $line" -ForegroundColor DarkYellow
      continue
    }
    if($response.id -eq 1) { $initResponse = $response }
  }
}
$initError = if($initResponse.PSObject.Properties['error']) { $initResponse.error } else { $null }
$initResult = if($initResponse.PSObject.Properties['result']) { $initResponse.result } else { $null }
if($initError -or -not $initResult) {
  StopHealthProcess
  Fail "Initialize failed: $($initResponse | ConvertTo-Json -Compress -Depth 12)"
}

SendJson @{ jsonrpc='2.0'; method='notifications/initialized'; params=@{} }

$pending = [System.Collections.Generic.HashSet[int]]::new()
1..$Count | ForEach-Object { $null = $pending.Add(1 + $_) } # ids 2..(Count+1)

for($i=0;$i -lt $Count;$i++){
  $id = 2 + $i
  SendReq $id 'tools/call' @{ name='health_check'; arguments=@{} }
}

$results = @{}
$deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs * $Count)

while($pending.Count -gt 0){
  if([DateTime]::UtcNow -gt $deadline){
    StopHealthProcess
    Fail "Timed out waiting for responses (remaining: $($pending.Count))"
  }
  $line = $null
  if($stdoutBuf.TryTake([ref]$line, 250)){
    try {
      $env = $line | ConvertFrom-Json -Depth 12
    } catch {
      Write-Host "[prod-health] Non-JSON line: $line" -ForegroundColor DarkYellow
      continue
    }
    $responseId = if($env.PSObject.Properties['id']) { $env.id } else { $null }
    if($null -ne $responseId -and $pending.Contains([int]$responseId)){
      $results[[int]$responseId] = $env
      $pending.Remove([int]$responseId) | Out-Null
    }
  }
}

Write-Host "[prod-health] All $Count responses received" -ForegroundColor Green

$failures = @()
foreach($kv in $results.GetEnumerator()){
  $id = $kv.Key; $env = $kv.Value
  $sent = $sendTimes[$id]
  $latencyMs = [int]([DateTime]::UtcNow - $sent).TotalMilliseconds
  $status = $null
  $responseError = if($env.PSObject.Properties['error']) { $env.error } else { $null }
  $responseResult = if($env.PSObject.Properties['result']) { $env.result } else { $null }
  if($responseResult){
    # Attempt to extract status from potential nested formats
    if($responseResult.PSObject.Properties['status'] -and $responseResult.status){ $status = $responseResult.status }
    elseif($responseResult.PSObject.Properties['data'] -and $responseResult.data -and $responseResult.data.status){ $status = $responseResult.data.status }
    elseif($responseResult.PSObject.Properties['content'] -and $responseResult.content){
      $c = $responseResult.content[0].text
      if($c -eq 'ok'){ $status = 'ok' }
      elseif($c -match '"status"\s*:\s*"ok"'){ $status = 'ok' }
    }
  }
  if($responseError){ $failures += "id $id error $($responseError.code) $($responseError.message)" }
  elseif($status -ne 'ok'){ $failures += "id $id missing/invalid status" }
  elseif($latencyMs -gt $PerCallBudgetMs){ $failures += "id $id latency $latencyMs ms > budget $PerCallBudgetMs" }
  else { Write-Host ("[prod-health] id {0} ok {1}ms" -f $id,$latencyMs) -ForegroundColor Cyan }
}

if($failures.Count){
  Write-Host '[prod-health] Failures:' -ForegroundColor Red
  $failures | ForEach-Object { Write-Host "  $_" -ForegroundColor Red }
  StopHealthProcess
  exit 1
}

Write-Host '[prod-health] Health verification passed.' -ForegroundColor Green
StopHealthProcess
exit 0

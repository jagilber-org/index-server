#!/usr/bin/env pwsh
<#
.SYNOPSIS
    Local CodeQL gate matching the GHAS workflow (.github/workflows/codeql.yml).

.DESCRIPTION
    Runs CodeQL security-extended JS/TS suite against changed files on the
    current branch. Fails the push if ANY error/critical (>= 9.0) finding
    is introduced relative to .codeql/baseline.sarif (or absolute if no
    baseline exists).

    This closes the gap that caused PR #275 / #277: Semgrep does not run
    CodeQL queries (e.g. js/type-confusion-through-parameter-tampering).

.NOTES
    First run: cold build ~8 min (TRAP extraction across all TS files).
    Warm runs: incremental ~1-2 min if only a few files changed.
    Opt-out: SKIP_CODEQL=1 (audit-logged via process.stderr).

    Tracked: upstream template issue #77 (template-level rollout).
#>
[CmdletBinding()]
param(
    [switch]$Force,
    [string]$Suite = 'codeql/javascript-queries:codeql-suites/javascript-security-extended.qls',
    # 7.0 = CodeQL "high". GitHub code scanning on the public mirror reports high
    # findings on a pull request; at 9.0 this hook saw them and passed (#872).
    [double]$FailThreshold = 7.0,
    [string]$DbPath,
    # Committed, compact: { "<rule>|<file>": <count> }. Counts, not line numbers,
    # so an unrelated edit above a known finding does not turn it into a new one.
    [string]$BaselinePath = '.github/codeql/baseline.json',
    # Rewrite $BaselinePath from this run's findings and exit 0.
    [switch]$UpdateBaseline,
    # Skip the database build and analysis and triage this SARIF file instead.
    [string]$TriageOnly,
    [string]$OutputPath,
    [string]$LogDir,
    [string]$Language,
    [int]$Threads = -1,
    [int]$Ram = -1
)

$ErrorActionPreference = 'Stop'

# Load repo-root .env so CODEQL_* keys flow into $env:* (existing $env wins).
$loadEnv = Join-Path (Split-Path -Parent $PSScriptRoot) 'Load-RepoEnv.ps1'
if (Test-Path -LiteralPath $loadEnv) { . $loadEnv | Out-Null }

# Resolve config: explicit param > env var > sensible default.
if (-not $DbPath)       { $DbPath       = if ($env:CODEQL_DB_PATH)     { $env:CODEQL_DB_PATH }     else { '.codeql/db-main' } }
if (-not $OutputPath)   { $OutputPath   = if ($env:CODEQL_OUTPUT_PATH) { $env:CODEQL_OUTPUT_PATH } else { '.codeql/results-prepush.sarif' } }
if (-not $LogDir)       { $LogDir       = if ($env:CODEQL_LOG_DIR)     { $env:CODEQL_LOG_DIR }     else { '.codeql/logs' } }
if (-not $Language)     { $Language     = if ($env:CODEQL_LANGUAGE)    { $env:CODEQL_LANGUAGE }    else { 'javascript' } }
if ($Threads -lt 0)     { $Threads      = if ($env:CODEQL_THREADS)     { [int]$env:CODEQL_THREADS } else { 0 } }
if ($Ram -lt 0)         { $Ram          = if ($env:CODEQL_RAM)         { [int]$env:CODEQL_RAM }     else { 8192 } }

# Ensure parent dirs for off-repo locations exist (CodeQL won't create them).
foreach ($p in @($DbPath, $OutputPath, $LogDir)) {
    $parent = Split-Path -Parent $p
    if ($parent -and -not (Test-Path -LiteralPath $parent)) {
        New-Item -ItemType Directory -Force -Path $parent | Out-Null
    }
}
if (-not (Test-Path -LiteralPath $LogDir)) {
    New-Item -ItemType Directory -Force -Path $LogDir | Out-Null
}

if (-not $TriageOnly) {
if ($env:SKIP_CODEQL -eq '1' -and -not $Force) {
    [Console]::Error.WriteLine('[codeql-pre-push] SKIPPED (SKIP_CODEQL=1) -- audit:' + (Get-Date -Format o))
    exit 0
}

# CI environments run the authoritative CodeQL workflow (.github/workflows/codeql.yml)
# directly. The pre-push replay job (pre-commit workflow) re-running this gate is
# redundant and would require installing the CodeQL CLI on every runner. Skip when
# we detect a CI environment unless explicitly forced.
if (-not $Force -and ($env:CI -eq 'true' -or $env:GITHUB_ACTIONS -eq 'true')) {
    [Console]::Error.WriteLine('[codeql-pre-push] SKIPPED (CI detected; authoritative CodeQL workflow runs separately) -- audit:' + (Get-Date -Format o))
    exit 0
}

# 1. CLI presence check
$codeql = Get-Command codeql -ErrorAction SilentlyContinue
if (-not $codeql) {
    [Console]::Error.WriteLine(@'
[codeql-pre-push] FAIL: codeql CLI not found.
Install: https://github.com/github/codeql-cli-binaries/releases
Then: codeql pack download codeql/javascript-queries
Or set SKIP_CODEQL=1 to bypass (NOT RECOMMENDED -- GHAS will still flag).
'@)
    exit 1
}

# 2. Decide whether to (re)build DB.
#    Rebuild if: DB missing, or any tracked src/scripts file is newer than the DB.
$rebuild = $false
# Resolve to absolute path: if $DbPath is already rooted (e.g. C:\codeql\...) use it
# as-is; otherwise treat as repo-relative. Join-Path mangles absolute paths.
if ([System.IO.Path]::IsPathRooted($DbPath)) {
    $dbDir = $DbPath
} else {
    $dbDir = Join-Path (Get-Location) $DbPath
}
if (-not (Test-Path -LiteralPath $dbDir)) {
    $rebuild = $true
    Write-Host "[codeql-pre-push] DB missing at $DbPath -- building (cold ~5-8 min)"
} else {
    # Detect unfinalized / partial DB (e.g. left over from an interrupted prior run).
    # CodeQL writes codeql-database.yml only on successful finalization; if absent,
    # analyze will fail with "needs to be finalized before running queries".
    $dbYml = Join-Path $dbDir 'codeql-database.yml'
    if (-not (Test-Path $dbYml)) {
        $rebuild = $true
        Write-Host "[codeql-pre-push] DB at $DbPath is unfinalized -- rebuilding"
    } else {
        $dbStamp = (Get-Item $dbDir).LastWriteTime
        $newer = Get-ChildItem -Path src, scripts, tests -Recurse -Include *.ts, *.tsx, *.js, *.cjs, *.mjs -File -ErrorAction SilentlyContinue |
            Where-Object { $_.LastWriteTime -gt $dbStamp } |
            Select-Object -First 1
        if ($newer) {
            $rebuild = $true
            Write-Host "[codeql-pre-push] source newer than DB ($($newer.FullName)) -- rebuilding"
        } else {
            Write-Host "[codeql-pre-push] reusing DB at $DbPath (warm run)"
        }
    }
}

if ($rebuild) {
    $sw = [System.Diagnostics.Stopwatch]::StartNew()
    $configFile = Join-Path (Get-Location) '.github/codeql/codeql-config.yml'
    $createArgs = @(
        'database', 'create', $DbPath,
        "--language=$Language",
        '--source-root=.',
        '--overwrite',
        "--threads=$Threads",
        "--ram=$Ram",
        '--logdir', $LogDir
    )
    if (Test-Path -LiteralPath $configFile) {
        $createArgs += @('--codescanning-config', $configFile)
    }
    Write-Host "[codeql-pre-push] codeql $($createArgs -join ' ')"
    # CodeQL's TRAP-import phase can fail on Windows when its own cache\working
    # directory cleanup races with file-system handles still held by the JVM
    # (or by Defender's real-time scan). Retry up to 2 times on the
    # well-known "process cannot access the file" cleanup error before failing.
    $maxAttempts = 3
    $attempt = 0
    $buildOk = $false
    while ($attempt -lt $maxAttempts -and -not $buildOk) {
        $attempt++
        if (Test-Path -LiteralPath $DbPath) { Remove-Item -LiteralPath $DbPath -Recurse -Force -ErrorAction SilentlyContinue }
        & codeql @createArgs 2>&1 | Out-File (Join-Path $LogDir 'build.log') -Encoding utf8
        if ($LASTEXITCODE -eq 0) { $buildOk = $true; break }
        $logTail = (Get-Content (Join-Path $LogDir 'build.log') -Tail 20 -ErrorAction SilentlyContinue) -join "`n"
        $isWindowsCacheLock = ($logTail -match 'Could not clear working directory') -or
                              ($logTail -match 'cache\\working' -and $logTail -match 'fatal error')
        if (-not $isWindowsCacheLock) { break }
        Write-Host "[codeql-pre-push] transient Windows cache\working file lock detected (attempt $attempt/$maxAttempts) -- waiting 5s and retrying"
        Start-Sleep -Seconds 5
    }
    if (-not $buildOk) {
        [Console]::Error.WriteLine("[codeql-pre-push] DB build FAILED -- see $LogDir\build.log")
        exit 1
    }
    Write-Host "[codeql-pre-push] DB built in $([math]::Round($sw.Elapsed.TotalSeconds,1))s"
}

# 3. Analyze
# Use a per-run log path to avoid file-lock conflicts when a previous push
# was interrupted and left a CodeQL process with analyze.log still open.
$sw2 = [System.Diagnostics.Stopwatch]::StartNew()
$analyzeRunLog = Join-Path $LogDir ("analyze-{0}.log" -f [datetime]::UtcNow.ToString('yyyyMMddHHmmss'))
& codeql database analyze $DbPath $Suite --format=sarif-latest --output=$OutputPath "--threads=$Threads" "--ram=$Ram" --quiet 2>&1 |
    Out-File $analyzeRunLog -Encoding utf8
$analyzeExitCode = $LASTEXITCODE
# Best-effort: update canonical analyze.log to the latest run (may be locked by a concurrent run)
try { Copy-Item $analyzeRunLog (Join-Path $LogDir 'analyze.log') -Force -ErrorAction Stop } catch {}
if ($analyzeExitCode -ne 0) {
    [Console]::Error.WriteLine("[codeql-pre-push] analyze FAILED -- see $analyzeRunLog")
    exit 1
}
Write-Host "[codeql-pre-push] analyzed in $([math]::Round($sw2.Elapsed.TotalSeconds,1))s"

} # end: not -TriageOnly

# 4. Triage SARIF: fail on a finding >= $FailThreshold in src/, scripts/ or
#    tests/ that the committed baseline does not already account for.
if ($TriageOnly) { $OutputPath = $TriageOnly }
$sarif = Get-Content $OutputPath -Raw | ConvertFrom-Json
$rules = @{}
foreach ($r in $sarif.runs[0].tool.driver.rules) { $rules[$r.id] = $r }
foreach ($ext in @($sarif.runs[0].tool.extensions)) {
    foreach ($r in @($ext.rules)) { if ($r -and $r.id) { $rules[$r.id] = $r } }
}

$found = @{}
$details = @{}
foreach ($r in $sarif.runs[0].results) {
    $loc = $r.locations[0].physicalLocation
    $uri = $loc.artifactLocation.uri
    # Only enforce on first-party source (skip dist/, node_modules, etc.)
    if ($uri -notmatch '^(src|scripts|tests)/') { continue }
    $rule = $rules[$r.ruleId]
    $sev = if ($rule.properties.'security-severity') { [double]$rule.properties.'security-severity' } else { 0.0 }
    if ($sev -lt $FailThreshold) { continue }
    $key = '{0}|{1}' -f $r.ruleId, $uri
    $found[$key] = 1 + [int]$found[$key]
    if (-not $details.ContainsKey($key)) { $details[$key] = @() }
    $details[$key] += [pscustomobject]@{
        Severity = $sev
        Rule     = $r.ruleId
        File     = $uri
        Line     = $loc.region.startLine
        Message  = $r.message.text
    }
}

if ($UpdateBaseline) {
    $ordered = [ordered]@{}
    foreach ($k in ($found.Keys | Sort-Object)) { $ordered[$k] = $found[$k] }
    $parent = Split-Path -Parent $BaselinePath
    if ($parent -and -not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
    [System.IO.File]::WriteAllText((Join-Path (Get-Location) $BaselinePath), (($ordered | ConvertTo-Json) -replace "`r`n", "`n") + "`n")
    $total = ($found.Values | Measure-Object -Sum).Sum
    Write-Host "[codeql-pre-push] baseline written to ${BaselinePath}: $total finding(s) in $($found.Count) rule/file pair(s) at severity >= $FailThreshold"
    exit 0
}

$baseline = @{}
if (Test-Path -LiteralPath $BaselinePath) {
    $base = Get-Content -LiteralPath $BaselinePath -Raw | ConvertFrom-Json
    foreach ($prop in $base.PSObject.Properties) { $baseline[$prop.Name] = [int]$prop.Value }
}

$critical = @()
foreach ($key in ($found.Keys | Sort-Object)) {
    $allowed = [int]$baseline[$key]
    if ($found[$key] -le $allowed) { continue }
    $critical += [pscustomobject]@{ Key = $key; Found = $found[$key]; Allowed = $allowed; Items = $details[$key] }
}

if ($critical.Count -gt 0) {
    $over = ($critical | ForEach-Object { $_.Found - $_.Allowed } | Measure-Object -Sum).Sum
    [Console]::Error.WriteLine("`n[codeql-pre-push] FAIL: $over finding(s) at severity >= $FailThreshold beyond the baseline:`n")
    foreach ($c in $critical) {
        [Console]::Error.WriteLine(("  {0}  (found {1}, baseline {2})" -f $c.Key, $c.Found, $c.Allowed))
        foreach ($f in $c.Items) {
            [Console]::Error.WriteLine(("    [{0}] {1}:{2}  {3}" -f $f.Severity, $f.File, $f.Line, ($f.Message -replace "`n", ' ')))
        }
    }
    [Console]::Error.WriteLine("`nPush blocked. Fix the findings. Only when a finding is a reviewed false positive:")
    [Console]::Error.WriteLine("  pwsh -NoProfile -File scripts/hooks/run-codeql-pre-push.ps1 -Force -UpdateBaseline")
    exit 1
}

$known = ($found.Values | Measure-Object -Sum).Sum
Write-Host "[codeql-pre-push] OK: 0 findings >= $FailThreshold severity beyond the baseline in src/, scripts/ or tests/ ($([int]$known) baselined)"
exit 0

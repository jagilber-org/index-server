<#
.SYNOPSIS
    Publish a prepared clean-room copy to a public mirror remote.

.DESCRIPTION
    Takes a directory prepared by New-CleanRoomCopy.ps1 and delivers it to a
    remote Git repository via force-push (DirectPublish), restricted review repo
    (CreateReviewRepo), or pull request (CreatePR).

    SAFETY CONTROLS:
    - Validates .publish-manifest.json exists and content hash matches
    - Enforces sanctioned remote list from .publish-config.json
    - Requires ConfirmImpact=High (PowerShell prompts by default)
    - Agents MUST NOT invoke this script

    This script is intended for human-supervised release workflows only.

.PARAMETER SourcePath
    Path to the clean-room directory prepared by New-CleanRoomCopy.ps1.
    Must contain a valid .publish-manifest.json.

.PARAMETER RemoteUrl
    URL of the public mirror remote. Must be in the sanctioned remote list
    defined in .publish-config.json.

.PARAMETER Tag
    Git tag to apply to the published commit.

.PARAMETER DirectPublish
    Force-push directly to the public mirror.

.PARAMETER CreateReviewRepo
    Create a restricted review repo on GitHub for inspection (requires gh CLI).

.PARAMETER ReviewOrg
    GitHub organization for restricted review repos.

.PARAMETER Force
    Skips confirmation prompts. Use with extreme caution.

.PARAMETER DryRun
    Performs all validation but skips the actual push or repo creation.

.PARAMETER SkipHashCheck
    Skip content hash verification. NOT RECOMMENDED ΓÇö use only when you have
    intentionally modified the prepared content after clean-room creation.

.PARAMETER CreatePR
    Push to a publish/<tag> branch on the public remote and open a pull request
    against main via gh CLI. The user reviews and merges manually.

    The branch is created from the public remote's main (shallow clone) so that
    the PR shares ancestry with main and `gh pr create` can compute a diff. The
    prepared snapshot from $SourcePath is then committed on top, replacing all
    tracked files. The published commit is therefore a single diff against main.

.PARAMETER PrBranch
    Branch name for the PR. Defaults to publish/<Tag> (or publish/latest if no tag).

.PARAMETER WaitForMerge
    CreatePR mode only. After opening the PR, poll until it is merged, then
    create the release tag pointing at the merge commit on main. Tag creation
    triggers the public Release workflow, which creates the GitHub Release.
    Without this switch the operator must tag manually after merging.

    If the wait times out, rerun the same command after merging. The script
    reuses the existing PR for the publish branch, including already-merged PRs
    whose body matches the prepared content hash, and resumes post-merge tagging.

.PARAMETER WaitForMergeTimeoutMinutes
    Maximum minutes to wait for the PR to be merged when -WaitForMerge is set.
    Default 60.

.PARAMETER AllowTagOverwrite
    Break-glass switch that allows overwriting an existing local or remote tag.
    By default, existing tags are treated as immutable and publish aborts.

.EXAMPLE
    .\Publish-ToMirror.ps1 -SourcePath ..\org\repo -RemoteUrl 'https://github.com/org/repo.git' -CreatePR -Tag v1.0.0

.EXAMPLE
    .\Publish-ToMirror.ps1 -SourcePath ..\org\repo -RemoteUrl 'https://github.com/org/repo.git' -DirectPublish

.EXAMPLE
    .\Publish-ToMirror.ps1 -SourcePath ..\org\repo -RemoteUrl 'https://github.com/org/repo.git' -CreateReviewRepo
#>
[CmdletBinding(SupportsShouldProcess, ConfirmImpact = 'High', DefaultParameterSetName = 'CreatePR')]
param(
    [Parameter(Mandatory)]
    [string]$SourcePath,

    [Parameter(Mandatory)]
    [string]$RemoteUrl,

    [string]$Tag,

    [Parameter(ParameterSetName = 'DirectPublish')]
    [switch]$DirectPublish,

    [Parameter(ParameterSetName = 'CreateReviewRepo')]
    [switch]$CreateReviewRepo,

    [Parameter(ParameterSetName = 'CreateReviewRepo')]
    [string]$ReviewOrg,

    [Parameter(ParameterSetName = 'CreatePR')]
    [switch]$CreatePR,

    [Parameter(ParameterSetName = 'CreatePR')]
    [string]$PrBranch,

    [Parameter(ParameterSetName = 'CreatePR')]
    [switch]$WaitForMerge,

    [Parameter(ParameterSetName = 'CreatePR')]
    [int]$WaitForMergeTimeoutMinutes = 60,

    # ── #269: post-tag Release workflow polling ──────────────────────────────
    # When CreatePR + WaitForMerge succeeds and a tag is created, optionally
    # poll the resulting tag-triggered Release workflow run and surface its
    # conclusion. If the workflow fails or times out, the script exits non-zero
    # so release pipelines can fail fast on broken publishes.
    [Parameter(ParameterSetName = 'CreatePR')]
    [switch]$WaitForRelease,

    [Parameter(ParameterSetName = 'CreatePR')]
    [int]$ReleaseWorkflowTimeoutMinutes = 30,

    [Parameter(ParameterSetName = 'CreatePR')]
    [string]$ReleaseWorkflowName = 'Release',

    [switch]$Force,

    [switch]$DryRun,

    [switch]$SkipHashCheck,

    [switch]$AllowTagOverwrite
)

$ErrorActionPreference = 'Stop'

# --- URL normalization: SSH ↔ HTTPS, trailing slash, .git suffix ---
function Write-NpmPublishWarning {
    # #867 (SR-11): a tag on the public mirror runs release.yml, which publishes
    # to npm @latest on purpose (owner decision 2026-09-16, 0c75900d). Say so at
    # the moment the tag is about to be created, not only in the docs.
    param([Parameter(Mandatory)][string]$ReleaseTag, [Parameter(Mandatory)][string]$Where)
    Write-Host ''
    Write-Host ('!' * 72) -ForegroundColor Red
    Write-Host " About to create tag $ReleaseTag on $Where." -ForegroundColor Red
    Write-Host ' That starts release.yml, which PUBLISHES TO NPM: npmjs.org @latest' -ForegroundColor Red
    Write-Host ' (prerelease versions go to @next), plus the GitHub Release, the Docker' -ForegroundColor Red
    Write-Host ' image and MCP Registry metadata. An npm version cannot be reused.' -ForegroundColor Red
    Write-Host ('!' * 72) -ForegroundColor Red
    Write-Host ''
}

function Normalize-GitUrl {
    param([string]$Url)
    $u = $Url.Trim()
    if ($u -match '^git@github\.com:(.+)$') {
        $u = "https://github.com/$($Matches[1])"
    }
    $u = $u.TrimEnd('/')
    $u = $u -replace '\.git$', ''
    return $u
}

function Copy-PreparedContent {
    param(
        [Parameter(Mandatory)]
        [string]$SourceRoot,

        [Parameter(Mandatory)]
        [string]$CurrentSource,

        [Parameter(Mandatory)]
        [string]$DestinationRoot
    )

    foreach ($entry in Get-ChildItem -LiteralPath $CurrentSource -Force) {
        if ($entry.Name -eq '.git') {
            continue
        }

        $relativePath = [System.IO.Path]::GetRelativePath($SourceRoot, $entry.FullName)
        $destinationPath = Join-Path $DestinationRoot $relativePath
        if ($entry.PSIsContainer) {
            New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null
            Copy-PreparedContent -SourceRoot $SourceRoot -CurrentSource $entry.FullName -DestinationRoot $DestinationRoot
            continue
        }

        $destinationParent = Split-Path $destinationPath -Parent
        if ($destinationParent -and -not (Test-Path $destinationParent)) {
            New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null
        }
        Copy-Item -LiteralPath $entry.FullName -Destination $destinationPath -Force
    }
}

function Test-TransientGitError {
    param([string]$Output)
    if (-not $Output) { return $false }
    # Patterns observed from intermittent Windows networking glitches that
    # are safe to retry without changing semantics. Keep this list narrow:
    # only failures that occur BEFORE any server-side state change.
    $patterns = @(
        'getaddrinfo\(\) thread failed to start',
        'Could not resolve host',
        'Failed to connect to .* Network is unreachable',
        'Connection timed out',
        'Connection reset by peer',
        'Operation timed out',
        'TLS connection was non-properly terminated',
        'unexpected disconnect while reading sideband packet',
        'RPC failed; (curl|HTTP)',
        'The requested URL returned error: 5\d\d',
        'fatal: early EOF',
        'fatal: the remote end hung up unexpectedly'
    )
    foreach ($p in $patterns) {
        if ($Output -match $p) { return $true }
    }
    return $false
}

function Invoke-Git {
    param(
        [Parameter(Mandatory)]
        [string[]]$Arguments,

        [Parameter(Mandatory)]
        [string]$WorkingDirectory,

        [hashtable]$Environment = @{},

        [switch]$CaptureOutput
    )

    Push-Location $WorkingDirectory
    $originalValues = @{}
    try {
        foreach ($key in $Environment.Keys) {
            $originalValues[$key] = [System.Environment]::GetEnvironmentVariable($key, 'Process')
            [System.Environment]::SetEnvironmentVariable($key, [string]$Environment[$key], 'Process')
        }

        if ($CaptureOutput) {
            $output = & git @Arguments 2>&1
            if ($LASTEXITCODE -ne 0) {
                Write-Error "git $($Arguments -join ' ') failed.`n$($output | Out-String)"
                return
            }
            return ($output | Out-String).Trim()
        }

        & git @Arguments
        if ($LASTEXITCODE -ne 0) {
            Write-Error "git $($Arguments -join ' ') failed."
            return
        }
    }
    finally {
        foreach ($key in $Environment.Keys) {
            [System.Environment]::SetEnvironmentVariable($key, $originalValues[$key], 'Process')
        }
        Pop-Location
    }
}

function Get-RemoteRefs {
    param(
        [Parameter(Mandatory)]
        [string]$RemoteName,

        [Parameter(Mandatory)]
        [ValidateSet('heads', 'tags')]
        [string]$RefKind,

        [Parameter(Mandatory)]
        [string]$WorkingDirectory
    )

    $output = Invoke-Git -Arguments @('ls-remote', '--refs', "--$RefKind", $RemoteName) -WorkingDirectory $WorkingDirectory -CaptureOutput
    if (-not $output) {
        return @()
    }

    $prefix = if ($RefKind -eq 'heads') { 'refs/heads/' } else { 'refs/tags/' }
    return $output -split "`r?`n" |
        ForEach-Object { ($_ -split '\s+')[1] } |
        Where-Object { $_ -and $_.StartsWith($prefix) } |
        ForEach-Object { $_.Substring($prefix.Length) }
}

# --- Validate source path ---
if (-not (Test-Path $SourcePath)) {
    Write-Error "Source path does not exist: $SourcePath"
    return
}

$manifestPath = Join-Path $SourcePath '.publish-manifest.json'
if (-not (Test-Path $manifestPath)) {
    Write-Error "No .publish-manifest.json found in $SourcePath. Run New-CleanRoomCopy.ps1 first."
    return
}

$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
Write-Host "Manifest loaded: source=$($manifest.sourceRepo), prepared=$($manifest.preparedAt), files=$($manifest.fileCount)"

# --- Verify content hash integrity ---
if (-not $SkipHashCheck) {
    Write-Host 'Verifying content hash integrity...'
    $allFiles = Get-ChildItem -Path $SourcePath -Recurse -File -Force |
        Where-Object { $_.Name -ne '.publish-manifest.json' } |
        # -Force is needed for dot-files on Linux and macOS; it also shows .git, which is not content.
        Where-Object { $_.FullName.Substring($SourcePath.Length) -notmatch '(^|[\\/])\.git([\\/]|$)' } |
        Sort-Object { $_.FullName.Substring($SourcePath.Length) }

    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    $hashStream = [System.IO.MemoryStream]::new()

    foreach ($file in $allFiles) {
        $relativePath = $file.FullName.Substring($SourcePath.Length).TrimStart('\', '/').Replace('\', '/')
        $pathBytes = [System.Text.Encoding]::UTF8.GetBytes($relativePath)
        $hashStream.Write($pathBytes, 0, $pathBytes.Length)
        $fileBytes = [System.IO.File]::ReadAllBytes($file.FullName)
        $hashStream.Write($fileBytes, 0, $fileBytes.Length)
    }

    $hashStream.Position = 0
    $computedHashBytes = $sha256.ComputeHash($hashStream)
    $computedHash = [BitConverter]::ToString($computedHashBytes).Replace('-', '').ToLowerInvariant()
    $hashStream.Dispose()
    $sha256.Dispose()

    if ($computedHash -ne $manifest.contentHash) {
        Write-Error @"
Content hash mismatch!
  Expected : $($manifest.contentHash)
  Computed : $computedHash

The prepared content has been modified since New-CleanRoomCopy.ps1 ran.
Re-run New-CleanRoomCopy.ps1 to regenerate a valid clean-room copy.
Use -SkipHashCheck only if you intentionally modified the content.
"@
        return
    }
    Write-Host "Content hash verified: $computedHash" -ForegroundColor Green
}
else {
    Write-Warning 'Content hash verification SKIPPED. Integrity of prepared content is not guaranteed.'
}

# --- Enforce sanctioned remote list ---
# Resolve config from script's repo root (not CWD) to prevent bypass via working directory
$repoRoot = (Split-Path -Parent (Split-Path -Parent $PSScriptRoot))
if (-not (Test-Path $repoRoot)) {
    # Fallback to git if script is not in expected location
    $repoRoot = & git rev-parse --show-toplevel 2>$null
    if ($repoRoot) { $repoRoot = $repoRoot.Trim() }
}

$publishConfigPath = if ($repoRoot) { Join-Path $repoRoot '.publish-config.json' } else { $null }
$publishConfig = $null

if ($publishConfigPath -and (Test-Path $publishConfigPath)) {
    $publishConfig = Get-Content $publishConfigPath -Raw | ConvertFrom-Json
    Write-Host "Publish config loaded: $publishConfigPath"

    # Check sanctioned remotes
    $normalizedUrl = Normalize-GitUrl $RemoteUrl

    # Validate sanctionedRemotes type
    if ($publishConfig.PSObject.Properties['sanctionedRemotes']) {
        if ($publishConfig.sanctionedRemotes -isnot [array]) {
            Write-Error 'sanctionedRemotes in .publish-config.json must be a JSON array, not a string.'
            return
        }
    }

    $sanctioned = @()
    if ($publishConfig.sanctionedRemotes) {
        $sanctioned = $publishConfig.sanctionedRemotes | ForEach-Object { Normalize-GitUrl $_ }
    }

    if ($sanctioned.Count -eq 0) {
        Write-Error @"
No sanctioned remotes configured in .publish-config.json.
Add at least one remote to sanctionedRemotes to authorize publish targets.
"@
        return
    }

    if ($normalizedUrl -notin $sanctioned) {
        Write-Error @"
Remote URL is not in the sanctioned remote list.
  Provided : $RemoteUrl
  Allowed  : $($publishConfig.sanctionedRemotes -join ', ')

Add the remote to .publish-config.json sanctionedRemotes to authorize it.
"@
        return
    }

    # Check DirectPublish policy — validate boolean type to prevent string coercion bypass
    if ($DirectPublish -and $publishConfig.PSObject.Properties['allowDirectPublish']) {
        if ($publishConfig.allowDirectPublish -isnot [bool]) {
            Write-Error 'allowDirectPublish in .publish-config.json must be boolean true or false, not a string.'
            return
        }
        if (-not $publishConfig.allowDirectPublish) {
            Write-Error @"
Direct publish is disabled in .publish-config.json.
Set "allowDirectPublish": true to enable force-push delivery.
Use -CreateReviewRepo for a private review workflow instead.
"@
            return
        }
    }
}
else {
    Write-Error @"
No .publish-config.json found at $publishConfigPath.
Sanctioned remote enforcement requires this file. Create it with sanctionedRemotes to authorize publish targets.
Publish cannot proceed without a sanctioned remote configuration (fail-closed).
"@
    return
}

function Get-PublishPrForBranch {
    param(
        [Parameter(Mandatory)]
        [string]$Repo,

        [Parameter(Mandatory)]
        [string]$Branch,

        [string]$ContentHash
    )

    $json = & gh pr list --repo $Repo --head $Branch --state all --limit 20 --json url,number,state,body,mergeCommit,updatedAt 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $json -or $json -eq '[]') {
        return $null
    }

    try {
        $prs = @($json | ConvertFrom-Json)
    }
    catch {
        Write-Warning "Could not parse existing PR list for branch '$Branch'; gh output was: $json"
        return $null
    }

    $open = @($prs | Where-Object { $_.state -eq 'OPEN' } | Sort-Object updatedAt -Descending | Select-Object -First 1)
    if ($open.Count -gt 0) {
        return $open[0]
    }

    $merged = @($prs | Where-Object {
            $_.state -eq 'MERGED' -and (
                -not $ContentHash -or
                ($_.body -and $_.body.Contains("Content-Hash: $ContentHash"))
            )
        } | Sort-Object updatedAt -Descending | Select-Object -First 1)
    if ($merged.Count -gt 0) {
        return $merged[0]
    }

    return $null
}

function Write-ReleaseWorkflowHandoff {
    param(
        [Parameter(Mandatory)]
        [string]$Repo,

        [Parameter(Mandatory)]
        [string]$Tag
    )

    Write-Host ''
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host ' RELEASE WORKFLOW HANDOFF' -ForegroundColor Cyan
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
    Write-Host "  Tag '$Tag' is the release trigger. Do NOT run gh release create;" -ForegroundColor White
    Write-Host '  .github/workflows/release.yml creates the GitHub Release.' -ForegroundColor White
    Write-Host ''
    Write-Host '  Watch the triggered run:' -ForegroundColor White
    Write-Host "       `$runId = gh run list --repo $Repo --workflow Release --limit 1 --json databaseId --jq '.[0].databaseId'" -ForegroundColor Yellow
    Write-Host "       gh run watch `$runId --repo $Repo" -ForegroundColor Yellow
    Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
}

# ── #269: poll the tag-triggered Release workflow and report conclusion ─────
function Wait-ReleaseWorkflowRun {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)]
        [string]$Repo,

        [Parameter(Mandatory)]
        [string]$Tag,

        [Parameter(Mandatory)]
        [string]$WorkflowName,

        [Parameter(Mandatory)]
        [int]$TimeoutMinutes,

        # Carved-out budget for Phase 1 (locating the run). Keeps a slow
        # runner-registration from starving Phase 2 (completion polling).
        # Default: min(3, half of TimeoutMinutes), floor 1.
        # See PR #411 squad review (Reliability blocker #1).
        [int]$DiscoveryTimeoutMinutes = 0,

        # Test-only seconds overrides. When > 0 they replace the per-minute
        # budgets, allowing the unit tests to drive timeouts in the
        # sub-second to a-few-seconds range without sleeping for minutes.
        # Production callers must leave these at 0.
        [int]$TimeoutSeconds = 0,
        [int]$DiscoveryTimeoutSeconds = 0,

        # Test-injection seam: a scriptblock invoked instead of the real
        # `gh` binary. It receives a string[] of args and must return a
        # two-element @($exitCode, $stdoutString) tuple. When unset, the
        # real `gh` CLI is used. See publishMirrorReleaseWaitBehavior.spec.ts.
        [scriptblock]$GhInvoker,

        # Pacing knobs (also for tests).
        [int]$DiscoveryPollSeconds = 5,
        [int]$CompletionPollSeconds = 10
    )

    if ($DiscoveryTimeoutMinutes -le 0) {
        $DiscoveryTimeoutMinutes = [Math]::Max(1, [Math]::Min(3, [int]($TimeoutMinutes / 2)))
    }

    if (-not $GhInvoker) {
        $GhInvoker = {
            param([string[]]$GhArgs)
            $out = & gh @GhArgs 2>$null
            return @($LASTEXITCODE, ($out | Out-String))
        }
    }

    Write-Host "[publish] Polling for Release workflow run triggered by tag '$Tag' on $Repo (total timeout: $TimeoutMinutes min; discovery window: $DiscoveryTimeoutMinutes min)..." -ForegroundColor Cyan

    $startTime = Get-Date
    if ($TimeoutSeconds -gt 0) {
        $deadline = $startTime.AddSeconds($TimeoutSeconds)
    } else {
        $deadline = $startTime.AddMinutes($TimeoutMinutes)
    }
    if ($DiscoveryTimeoutSeconds -gt 0) {
        $discoveryDeadline = $startTime.AddSeconds($DiscoveryTimeoutSeconds)
    } else {
        $discoveryDeadline = $startTime.AddMinutes($DiscoveryTimeoutMinutes)
    }
    $runId = $null
    $consecutiveErrors = 0
    $sustainedErrorLogged = $false

    # Phase 1: locate the run created for this tag (event=push, head_branch=Tag).
    while ((Get-Date) -lt $discoveryDeadline) {
        $invokeArgs = @('run','list','--repo',$Repo,'--workflow',$WorkflowName,'--event','push','--branch',$Tag,'--limit','5','--json','databaseId,headBranch,status,conclusion,event')
        $result = & $GhInvoker $invokeArgs
        $exitCode = [int]$result[0]
        $listJson = [string]$result[1]
        if ($exitCode -eq 0 -and $listJson) {
            try {
                $runs = $listJson | ConvertFrom-Json
                $match = $runs | Where-Object { $_.headBranch -eq $Tag } | Select-Object -First 1
                if ($match -and $match.databaseId) {
                    $runId = $match.databaseId
                    if ($consecutiveErrors -gt 0) {
                        Write-Host "[publish] Discovery recovered after $consecutiveErrors transient gh failure(s)." -ForegroundColor DarkGray
                    }
                    break
                }
                # JSON OK but no matching run yet — not an error.
                $consecutiveErrors = 0
            } catch {
                $consecutiveErrors++
                if ($consecutiveErrors -eq 1) {
                    Write-Host "[publish] Discovery: transient JSON parse error from gh (will keep polling)." -ForegroundColor DarkGray
                } elseif ($consecutiveErrors -ge 6 -and -not $sustainedErrorLogged) {
                    Write-Warning "Discovery has hit $consecutiveErrors consecutive gh JSON-parse errors; output may be malformed."
                    $sustainedErrorLogged = $true
                }
            }
        } else {
            $consecutiveErrors++
            if ($consecutiveErrors -eq 1) {
                Write-Host "[publish] Discovery: gh call returned exit=$exitCode (transient — will keep polling)." -ForegroundColor DarkGray
            } elseif ($consecutiveErrors -ge 6 -and -not $sustainedErrorLogged) {
                Write-Warning "Discovery has hit $consecutiveErrors consecutive gh failures; check gh auth / network."
                $sustainedErrorLogged = $true
            }
        }
        Start-Sleep -Seconds $DiscoveryPollSeconds
    }

    if (-not $runId) {
        Write-Warning "Release workflow run for tag '$Tag' not found within discovery window ($DiscoveryTimeoutMinutes min)."
        return [pscustomobject]@{
            Found              = $false
            Status             = $null
            Conclusion         = $null
            RunId              = $null
            Url                = $null
            DiscoveryTimedOut  = $true
            CompletionTimedOut = $false
        }
    }

    $remainingMin = [int](($deadline - (Get-Date)).TotalMinutes)
    Write-Host "[publish] Release workflow run #$runId found; waiting for completion (up to $remainingMin min remaining)..." -ForegroundColor Cyan

    # Phase 2: poll status until completed or deadline.
    $status = $null
    $conclusion = $null
    $url = $null
    $consecutiveErrors = 0
    $sustainedErrorLogged = $false
    while ((Get-Date) -lt $deadline) {
        $invokeArgs = @('run','view',[string]$runId,'--repo',$Repo,'--json','status,conclusion,url')
        $result = & $GhInvoker $invokeArgs
        $exitCode = [int]$result[0]
        $runJson = [string]$result[1]
        if ($exitCode -eq 0 -and $runJson) {
            try {
                $run = $runJson | ConvertFrom-Json
                $status = $run.status
                $conclusion = $run.conclusion
                $url = $run.url
                if ($consecutiveErrors -gt 0) {
                    Write-Host "[publish] Completion polling recovered after $consecutiveErrors transient gh failure(s)." -ForegroundColor DarkGray
                    $consecutiveErrors = 0
                    $sustainedErrorLogged = $false
                }
                if ($status -eq 'completed') { break }
            } catch {
                $consecutiveErrors++
                if ($consecutiveErrors -eq 1) {
                    Write-Host "[publish] Completion: transient JSON parse error from gh (will keep polling)." -ForegroundColor DarkGray
                } elseif ($consecutiveErrors -ge 6 -and -not $sustainedErrorLogged) {
                    Write-Warning "Completion polling has hit $consecutiveErrors consecutive gh JSON-parse errors."
                    $sustainedErrorLogged = $true
                }
            }
        } else {
            $consecutiveErrors++
            if ($consecutiveErrors -eq 1) {
                Write-Host "[publish] Completion: gh call returned exit=$exitCode (transient — will keep polling)." -ForegroundColor DarkGray
            } elseif ($consecutiveErrors -ge 6 -and -not $sustainedErrorLogged) {
                Write-Warning "Completion polling has hit $consecutiveErrors consecutive gh failures."
                $sustainedErrorLogged = $true
            }
        }
        Start-Sleep -Seconds $CompletionPollSeconds
    }

    return [pscustomobject]@{
        Found              = $true
        Status             = $status
        Conclusion         = $conclusion
        RunId              = $runId
        Url                = $url
        DiscoveryTimedOut  = $false
        CompletionTimedOut = ($status -ne 'completed')
    }
}

# --- Default review org from RemoteUrl ---
if (-not $ReviewOrg -and $RemoteUrl -match 'github\.com[/:]([^/]+)/') {
    $ReviewOrg = $matches[1]
}

# --- Default delivery mode ---
if (-not $DirectPublish -and -not $CreateReviewRepo -and -not $CreatePR) {
    $CreatePR = $true
    Write-Host 'No delivery mode specified; defaulting to CreatePR.' -ForegroundColor Yellow
}

# --- DryRun checkpoint ---
if ($DryRun) {
    if ($DirectPublish) {
        Write-Host "[DRY RUN] Would force-push to $RemoteUrl"
    }
    elseif ($CreatePR) {
        $dryBranch = if ($PrBranch) { $PrBranch } elseif ($Tag) { "publish/$Tag" } else { 'publish/latest' }
        Write-Host "[DRY RUN] Would push branch '$dryBranch' to $RemoteUrl and open a PR"
    }
    else {
        Write-Host "[DRY RUN] Would create restricted review repo under $ReviewOrg"
    }
    return
}

# --- Delivery ---
$publishWorkspace = Join-Path ([System.IO.Path]::GetTempPath()) "publish-mirror-$([System.Guid]::NewGuid().ToString('n'))"

try {
    if ($CreatePR) {
        # Clone main from the public remote so the publish branch shares ancestry
        # with main. Without a common merge base, `gh pr create` fails with
        # "No commits between main and <branch>" because GitHub cannot compute a diff.
        # The remote is named 'public' to match the rest of the script.
        $branchName = if ($PrBranch) { $PrBranch } elseif ($Tag) { "publish/$Tag" } else { 'publish/latest' }

        $cloneAttempts = 3
        $cloneBackoff = 5
        $cloneSucceeded = $false
        for ($cloneAttempt = 1; $cloneAttempt -le $cloneAttempts; $cloneAttempt++) {
            $cloneOutput = & git clone --origin public --branch main --single-branch --depth 1 -- $RemoteUrl $publishWorkspace 2>&1
            $cloneExit = $LASTEXITCODE
            $cloneOutStr = ($cloneOutput | Out-String)
            $cloneOutStr.TrimEnd() -split "`r?`n" | ForEach-Object { if ($_) { Write-Host $_ } }
            if ($cloneExit -eq 0 -and (Test-Path (Join-Path $publishWorkspace '.git'))) {
                $cloneSucceeded = $true
                break
            }
            if ($cloneAttempt -lt $cloneAttempts -and (Test-TransientGitError -Output $cloneOutStr)) {
                $delay = $cloneBackoff * [Math]::Pow(2, $cloneAttempt - 1)
                Write-Warning "git clone failed with transient network error (attempt $cloneAttempt/$cloneAttempts). Retrying in ${delay}s..."
                # Clean partial clone before retry so the next attempt starts fresh.
                if (Test-Path $publishWorkspace) {
                    Remove-Item -LiteralPath $publishWorkspace -Recurse -Force -ErrorAction SilentlyContinue
                }
                Start-Sleep -Seconds $delay
                continue
            }
            break
        }
        if (-not $cloneSucceeded) {
            Write-Error "Failed to clone '$RemoteUrl' (branch main). Verify the remote exists, 'main' is the default branch, and you have read access."
            return
        }

        Invoke-Git -Arguments @('checkout', '-b', $branchName) -WorkingDirectory $publishWorkspace

        # Replace tracked content with the prepared snapshot. Use --ignore-unmatch
        # so an empty index does not fail the run, and clear stragglers from the
        # working tree so the commit reflects exactly $SourcePath.
        Invoke-Git -Arguments @('rm', '-rf', '--ignore-unmatch', '--quiet', '.') -WorkingDirectory $publishWorkspace
        Get-ChildItem -LiteralPath $publishWorkspace -Force |
            Where-Object { $_.Name -ne '.git' } |
            Remove-Item -Recurse -Force -ErrorAction SilentlyContinue

        Copy-PreparedContent -SourceRoot $SourcePath -CurrentSource $SourcePath -DestinationRoot $publishWorkspace
        Invoke-Git -Arguments @('add', '-A') -WorkingDirectory $publishWorkspace
    }
    else {
        # Orphan-init flow for DirectPublish and CreateReviewRepo: the published
        # branch intentionally has no shared history (clean-room snapshot).
        New-Item -ItemType Directory -Path $publishWorkspace -Force | Out-Null
        Copy-PreparedContent -SourceRoot $SourcePath -CurrentSource $SourcePath -DestinationRoot $publishWorkspace
        Invoke-Git -Arguments @('init') -WorkingDirectory $publishWorkspace
        Invoke-Git -Arguments @('checkout', '-b', 'main') -WorkingDirectory $publishWorkspace
        Invoke-Git -Arguments @('add', '-A') -WorkingDirectory $publishWorkspace
    }

    $commitMsg = "Publish from $($manifest.sourceRepo)"
    if ($Tag) { $commitMsg += " ($Tag)" }
    $commitMsg += "`n`nContent-Hash: $($manifest.contentHash)"
    Invoke-Git -Arguments @('commit', '-m', $commitMsg, '--allow-empty') -WorkingDirectory $publishWorkspace

    # #867 (SR-14): what is committed must be exactly what was reviewed. The
    # clean room holds $manifest.fileCount hashed files plus the manifest
    # itself; a .gitignore rule that drops a reviewed file, or a stray file in
    # the clean-room folder, makes the counts differ.
    if ($manifest.fileCount) {
        $committedFiles = @((Invoke-Git -Arguments @('ls-files') -WorkingDirectory $publishWorkspace -CaptureOutput) -split "`r?`n" | Where-Object { $_ })
        $expectedFiles = [int]$manifest.fileCount + 1
        if ($committedFiles.Count -ne $expectedFiles) {
            Write-Error "Commit holds $($committedFiles.Count) files, which does not match the reviewed clean room ($expectedFiles = manifest fileCount $($manifest.fileCount) + .publish-manifest.json). Nothing was pushed."
            return
        }
        Write-Host "Committed file count matches the reviewed clean room: $($committedFiles.Count)." -ForegroundColor Green
    }

    if ($DirectPublish) {
        if (-not $PSCmdlet.ShouldProcess($RemoteUrl, 'Force-push to public mirror')) {
            Write-Host 'Aborted.'
            return
        }

        # Compute SHA-256 bypass token matching pre-push-public-guard.cjs expectations
        $publishTag = if ($Tag) { $Tag } else { 'untagged' }
        $today = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
        $tokenInput = "publish-$publishTag-$today"
        $sha256 = [System.Security.Cryptography.SHA256]::Create()
        $hashBytes = $sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($tokenInput))
        $publishToken = ($hashBytes | ForEach-Object { $_.ToString('x2') }) -join ''
        $publishEnv = @{
            PUBLISH_OVERRIDE = $publishToken
            PUBLISH_TAG      = $publishTag
        }
        $existingRemote = Invoke-Git -Arguments @('remote') -WorkingDirectory $publishWorkspace -CaptureOutput
        if ($existingRemote -split "`r?`n" | Where-Object { $_ -eq 'public' }) {
            Invoke-Git -Arguments @('remote', 'remove', 'public') -WorkingDirectory $publishWorkspace
        }
        Invoke-Git -Arguments @('remote', 'add', 'public', $RemoteUrl) -WorkingDirectory $publishWorkspace

        $staleBranches = Get-RemoteRefs -RemoteName 'public' -RefKind 'heads' -WorkingDirectory $publishWorkspace |
            Where-Object { $_ -ne 'main' }
        foreach ($branchName in $staleBranches) {
            Invoke-Git -Arguments @('push', 'public', '--delete', $branchName) `
                -WorkingDirectory $publishWorkspace `
                -Environment $publishEnv
        }

        # Only remove the specific tag being published when -AllowTagOverwrite is set.
        # Existing remote tags are preserved to avoid orphaning GitHub Releases.
        # See upstream template issue #47.

        if ($Tag) {
            $remoteTagRef = Invoke-Git -Arguments @('ls-remote', '--tags', 'public', "refs/tags/$Tag") `
                -WorkingDirectory $publishWorkspace `
                -CaptureOutput
            if ($remoteTagRef -and -not $AllowTagOverwrite) {
                Write-Error "Tag '$Tag' already exists on the remote. Re-run with -AllowTagOverwrite to replace it."
                return
            }

            if ($AllowTagOverwrite) {
                Write-Warning "Overwriting tag '$Tag' because -AllowTagOverwrite was provided."
                if ($remoteTagRef) {
                    Invoke-Git -Arguments @('push', 'public', ":refs/tags/$Tag") `
                        -WorkingDirectory $publishWorkspace `
                        -Environment $publishEnv
                }
                Invoke-Git -Arguments @('tag', '-f', '-a', $Tag, '-m', "Release $Tag") -WorkingDirectory $publishWorkspace
            }
            else {
                Invoke-Git -Arguments @('tag', '-a', $Tag, '-m', "Release $Tag") -WorkingDirectory $publishWorkspace
            }
        }

        Invoke-Git -Arguments @('push', 'public', 'HEAD:main', '--force') `
            -WorkingDirectory $publishWorkspace `
            -Environment $publishEnv

        if ($Tag) {
            Write-NpmPublishWarning -ReleaseTag $Tag -Where $RemoteUrl
            $tagPushArgs = @('push', 'public')
            if ($AllowTagOverwrite) { $tagPushArgs += '--force' }
            $tagPushArgs += "refs/tags/$Tag"
            Invoke-Git -Arguments $tagPushArgs `
                -WorkingDirectory $publishWorkspace `
                -Environment $publishEnv
        }
        Write-Host "Published directly to $RemoteUrl" -ForegroundColor Green
    }
    elseif ($CreatePR) {
        # CreatePR mode
        if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
            Write-Error 'GitHub CLI (gh) is required for -CreatePR. Install from https://cli.github.com.'
            return
        }

        # $branchName was set above when the workspace was cloned from main.

        if (-not $PSCmdlet.ShouldProcess("$RemoteUrl (branch: $branchName)", 'Push branch and open PR')) {
            Write-Host 'Aborted.'
            return
        }

        # Compute SHA-256 bypass token matching pre-push-public-guard.cjs expectations
        $publishTag = if ($Tag) { $Tag } else { 'untagged' }
        $today = (Get-Date).ToUniversalTime().ToString('yyyy-MM-dd')
        $tokenInput = "publish-$publishTag-$today"
        $sha256 = [System.Security.Cryptography.SHA256]::Create()
        $hashBytes = $sha256.ComputeHash([System.Text.Encoding]::UTF8.GetBytes($tokenInput))
        $publishToken = ($hashBytes | ForEach-Object { $_.ToString('x2') }) -join ''
        $publishEnv = @{
            PUBLISH_OVERRIDE = $publishToken
            PUBLISH_TAG      = $publishTag
        }

        # The 'public' remote was set up by `git clone --origin public` above.
        # Reset it defensively in case anything mutated it.
        $existingRemote = Invoke-Git -Arguments @('remote') -WorkingDirectory $publishWorkspace -CaptureOutput
        if ($existingRemote -split "`r?`n" | Where-Object { $_ -eq 'public' }) {
            Invoke-Git -Arguments @('remote', 'set-url', 'public', $RemoteUrl) -WorkingDirectory $publishWorkspace
        }
        else {
            Invoke-Git -Arguments @('remote', 'add', 'public', $RemoteUrl) -WorkingDirectory $publishWorkspace
        }

        # Push to the PR branch (not main). Retry on transient network failures
        # (idempotent: pushing the same commits twice is a no-op on the remote).
        $pushAttempts = 3
        $pushBackoff = 5
        $pushSucceeded = $false
        for ($pushAttempt = 1; $pushAttempt -le $pushAttempts; $pushAttempt++) {
            try {
                Invoke-Git -Arguments @('push', 'public', "HEAD:refs/heads/$branchName", '--force') `
                    -WorkingDirectory $publishWorkspace `
                    -Environment $publishEnv
                $pushSucceeded = $true
                break
            }
            catch {
                $pushOutput = "$_"
                if ($pushAttempt -lt $pushAttempts -and (Test-TransientGitError -Output $pushOutput)) {
                    $delay = $pushBackoff * [Math]::Pow(2, $pushAttempt - 1)
                    Write-Warning "git push failed with transient network error (attempt $pushAttempt/$pushAttempts). Retrying in ${delay}s..."
                    Start-Sleep -Seconds $delay
                    continue
                }
                throw
            }
        }
        if (-not $pushSucceeded) {
            throw "git push to '$branchName' failed after $pushAttempts attempts."
        }

        # Extract org/repo from RemoteUrl for gh pr create
        $normalizedPrUrl = Normalize-GitUrl $RemoteUrl
        $prRepo = $normalizedPrUrl -replace '^https://github\.com/', ''

        $prAlreadyExisted = $false
        $prReady = $false
        $existingPublishPr = Get-PublishPrForBranch -Repo $prRepo -Branch $branchName -ContentHash $manifest.contentHash
        if ($existingPublishPr) {
            $prUrl = $existingPublishPr.url
            $prAlreadyExisted = $true
            $prReady = $true
            Write-Host "Reusing existing PR #$($existingPublishPr.number) for branch '$branchName' ($($existingPublishPr.state))." -ForegroundColor Yellow
        }
        else {
            $prTitle = "Publish from $($manifest.sourceRepo)"
            if ($Tag) { $prTitle += " ($Tag)" }
            $prBody = "Content-Hash: $($manifest.contentHash)`nSource: $($manifest.sourceRepo)`nPrepared: $($manifest.preparedAt)"

            $prUrl = & gh pr create --repo $prRepo --base main --head $branchName --title $prTitle --body $prBody 2>&1
            if ($LASTEXITCODE -ne 0) {
                Write-Warning "Branch pushed but PR creation via gh failed: $prUrl"
                $existingPublishPr = Get-PublishPrForBranch -Repo $prRepo -Branch $branchName -ContentHash $manifest.contentHash
                if ($existingPublishPr) {
                    Write-Host "Reusing existing PR #$($existingPublishPr.number) for branch '$branchName' ($($existingPublishPr.state))." -ForegroundColor Yellow
                    $prUrl = $existingPublishPr.url
                    $prAlreadyExisted = $true
                    $prReady = $true
                }
                else {
                    Write-Host "Create the PR manually at: $normalizedPrUrl/compare/main...$($branchName)?expand=1" -ForegroundColor Yellow
                }
            }
            else {
                $prReady = $true
            }
        }

        if ($prReady -and $prUrl) {
            Write-Host ''
            Write-Host '============================================================' -ForegroundColor Cyan
            if ($prAlreadyExisted) {
                Write-Host ' PULL REQUEST UPDATED (existing PR for branch reused)' -ForegroundColor Cyan
            } else {
                Write-Host ' PULL REQUEST CREATED' -ForegroundColor Cyan
            }
            Write-Host '============================================================' -ForegroundColor Cyan
            Write-Host "  PR     : $prUrl" -ForegroundColor Yellow
            Write-Host "  Branch : $branchName" -ForegroundColor Yellow
            Write-Host '  Review the PR, then merge via GitHub web UI.' -ForegroundColor White
            Write-Host '============================================================' -ForegroundColor Cyan
            Write-Host ''

            if ($WaitForMerge) {
                if (-not $Tag) {
                    Write-Warning '-WaitForMerge requested but -Tag was not provided; skipping post-merge tagging.'
                }
                else {
                    # Extract PR number from the URL gh just printed (e.g. https://github.com/org/repo/pull/40).
                    $prUrlText = ($prUrl | Out-String).Trim()
                    $prNumber = $null
                    if ($prUrlText -match '/pull/(\d+)\s*$') { $prNumber = [int]$Matches[1] }
                    if (-not $prNumber) {
                        Write-Warning "Could not parse PR number from '$prUrlText'; skipping post-merge tagging."
                    }
                    else {
                        Write-Host "[publish] Waiting for PR #$prNumber to be merged (timeout: $WaitForMergeTimeoutMinutes min)..." -ForegroundColor Cyan

                        $deadline = (Get-Date).AddMinutes($WaitForMergeTimeoutMinutes)
                        $mergeCommitSha = $null
                        while ((Get-Date) -lt $deadline) {
                            $prJson = & gh pr view $prNumber --repo $prRepo --json state,mergeCommit 2>$null
                            if ($LASTEXITCODE -eq 0 -and $prJson) {
                                try {
                                    $prState = ($prJson | ConvertFrom-Json)
                                    if ($prState.state -eq 'MERGED' -and $prState.mergeCommit -and $prState.mergeCommit.oid) {
                                        $mergeCommitSha = $prState.mergeCommit.oid
                                        break
                                    }
                                    elseif ($prState.state -eq 'CLOSED') {
                                        Write-Warning "PR #$prNumber was closed without merging; skipping tag."
                                        break
                                    }
                                }
                                catch {
                                    # Ignore parse error and retry.
                                }
                            }
                            Start-Sleep -Seconds 30
                        }

                        if (-not $mergeCommitSha) {
                            Write-Warning "PR #$prNumber not merged within $WaitForMergeTimeoutMinutes min; tag '$Tag' was not created."
                        }
                        else {
                            Write-Host "[publish] PR #$prNumber merged at $mergeCommitSha; creating tag '$Tag'..." -ForegroundColor Cyan

                            # Verify tag does not already exist (or remove if -AllowTagOverwrite).
                            $existingTag = & gh api "repos/$prRepo/git/refs/tags/$Tag" 2>$null
                            $tagExists = ($LASTEXITCODE -eq 0 -and $existingTag -and $existingTag -notmatch 'Not Found')
                            if ($tagExists -and -not $AllowTagOverwrite) {
                                $existingTagSha = $null
                                try {
                                    $existingTagObj = $existingTag | ConvertFrom-Json
                                    $existingTagSha = $existingTagObj.object.sha
                                }
                                catch {
                                    # Fall through to the immutable-tag error below.
                                }
                                if ($existingTagSha -eq $mergeCommitSha) {
                                    Write-Host "[publish] Tag '$Tag' already points at $mergeCommitSha on $prRepo; post-merge tagging is complete." -ForegroundColor Green
                                    Write-ReleaseWorkflowHandoff -Repo $prRepo -Tag $Tag
                                    return
                                }
                                Write-Error "Tag '$Tag' already exists on $prRepo at $existingTagSha, expected $mergeCommitSha. Re-run with -AllowTagOverwrite only after confirming the published release should move."
                                return
                            }
                            if ($tagExists -and $AllowTagOverwrite) {
                                Write-Warning "Overwriting existing tag '$Tag' on $prRepo (-AllowTagOverwrite)."
                                & gh api -X DELETE "repos/$prRepo/git/refs/tags/$Tag" 2>&1 | Out-Null
                            }

                            Write-NpmPublishWarning -ReleaseTag $Tag -Where $prRepo
                            $tagPayload = @{
                                ref = "refs/tags/$Tag"
                                sha = $mergeCommitSha
                            } | ConvertTo-Json -Compress
                            $tagResult = $tagPayload | & gh api -X POST "repos/$prRepo/git/refs" --input - 2>&1
                            if ($LASTEXITCODE -ne 0) {
                                Write-Warning "Failed to create tag '$Tag' on $prRepo via gh api: $tagResult"
                            }
                            else {
                                Write-Host "[publish] Tag '$Tag' -> $mergeCommitSha created on $prRepo." -ForegroundColor Green
                                Write-ReleaseWorkflowHandoff -Repo $prRepo -Tag $Tag

                                # #269: optionally poll the resulting Release workflow run.
                                if ($WaitForRelease) {
                                    $runResult = Wait-ReleaseWorkflowRun `
                                        -Repo $prRepo `
                                        -Tag $Tag `
                                        -WorkflowName $ReleaseWorkflowName `
                                        -TimeoutMinutes $ReleaseWorkflowTimeoutMinutes

                                    if (-not $runResult.Found) {
                                        Write-Warning "Release workflow run was not located in time; treating as failure."
                                        $script:ReleaseWorkflowFailed = $true
                                    }
                                    elseif ($runResult.Status -ne 'completed') {
                                        Write-Warning "Release workflow run #$($runResult.RunId) did not complete within $ReleaseWorkflowTimeoutMinutes min (status=$($runResult.Status))."
                                        $script:ReleaseWorkflowFailed = $true
                                    }
                                    elseif ($runResult.Conclusion -ne 'success') {
                                        Write-Warning "Release workflow run #$($runResult.RunId) concluded '$($runResult.Conclusion)'. See $($runResult.Url)"
                                        $script:ReleaseWorkflowFailed = $true
                                    }
                                    else {
                                        Write-Host "[publish] Release workflow run #$($runResult.RunId) succeeded: $($runResult.Url)" -ForegroundColor Green
                                    }
                                }
                            }
                        }
                    }
                }
            }
            else {
                Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
                Write-Host ' NEXT STEPS (after PR is merged)' -ForegroundColor Cyan
                Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
                if ($Tag) {
                    $prUrlText = ($prUrl | Out-String).Trim()
                    $prNumber = $null
                    if ($prUrlText -match '/pull/(\d+)\s*$') { $prNumber = [int]$Matches[1] }
                    Write-Host '  1. Capture the PR merge commit SHA after the PR is merged:' -ForegroundColor White
                    if ($prNumber) {
                        Write-Host "       `$sha = gh pr view $prNumber --repo $prRepo --json mergeCommit --jq .mergeCommit.oid" -ForegroundColor Yellow
                    }
                    else {
                        Write-Host "       `$sha = gh api repos/$prRepo/commits/main --jq .sha" -ForegroundColor Yellow
                    }
                    Write-Host '  2. Create the release tag at that exact commit. THIS PUBLISHES TO NPM @latest' -ForegroundColor White
                    Write-Host '     (release.yml runs on the tag; prerelease versions go to @next):' -ForegroundColor White
                    Write-Host "       gh api -X POST repos/$prRepo/git/refs -f ref='refs/tags/$Tag' -f sha=`$sha" -ForegroundColor Yellow
                    Write-Host '  3. Watch the tag-triggered Release workflow:' -ForegroundColor White
                    Write-Host "       `$runId = gh run list --repo $prRepo --workflow Release --limit 1 --json databaseId --jq '.[0].databaseId'" -ForegroundColor Yellow
                    Write-Host "       gh run watch `$runId --repo $prRepo" -ForegroundColor Yellow
                    Write-Host ''
                    Write-Host "  Or skip these steps next time by re-running this script with: -WaitForMerge -Tag $Tag" -ForegroundColor DarkGray
                } else {
                    Write-Host '  No -Tag was supplied; tag/release skipped. To tag manually:' -ForegroundColor White
                    Write-Host "       `$sha = gh api repos/$prRepo/commits/main --jq .sha" -ForegroundColor Yellow
                    Write-Host "       gh api -X POST repos/$prRepo/git/refs -f ref='refs/tags/<vX.Y.Z>' -f sha=`$sha" -ForegroundColor Yellow
                    Write-Host "       gh run list --repo $prRepo --workflow Release --limit 1" -ForegroundColor Yellow
                }
                Write-Host '------------------------------------------------------------' -ForegroundColor Cyan
            }
        }
    }
    else {
        # CreateReviewRepo mode
        if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
            Write-Error 'GitHub CLI (gh) is required for -CreateReviewRepo. Install from https://cli.github.com.'
            return
        }

        if (-not $ReviewOrg) {
            Write-Error 'Cannot determine review org. Specify -ReviewOrg or ensure -RemoteUrl contains a GitHub org.'
            return
        }

        $timestamp = Get-Date -Format 'yyyyMMddHHmmss'
        $reviewRepoName = "$($manifest.sourceRepo)-review-$timestamp"

        if (-not $PSCmdlet.ShouldProcess("$ReviewOrg/$reviewRepoName", 'Create restricted review repo')) {
            Write-Host 'Aborted.'
            return
        }

        & gh repo create "$ReviewOrg/$reviewRepoName" --private --confirm 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Error "Failed to create review repo '$ReviewOrg/$reviewRepoName'. Verify gh auth status."
            return
        }

        $reviewUrl = "https://github.com/$ReviewOrg/$reviewRepoName.git"
        Invoke-Git -Arguments @('remote', 'add', 'review', $reviewUrl) -WorkingDirectory $publishWorkspace
        Invoke-Git -Arguments @('push', 'review', 'HEAD:main') -WorkingDirectory $publishWorkspace

        Write-Host ''
        Write-Host '============================================================' -ForegroundColor Cyan
        Write-Host ' PRIVATE REVIEW REPO CREATED' -ForegroundColor Cyan
        Write-Host '============================================================' -ForegroundColor Cyan
        Write-Host "  Repo : https://github.com/$ReviewOrg/$reviewRepoName" -ForegroundColor Yellow
        Write-Host '  Scope: Private - only org members can view.' -ForegroundColor Yellow
        Write-Host ''
        Write-Host '  Review the content, then either:' -ForegroundColor White
        Write-Host "    1. Run: Publish-ToMirror.ps1 -SourcePath '$SourcePath' -RemoteUrl '$RemoteUrl' -DirectPublish" -ForegroundColor White
        Write-Host "    2. Delete review repo: gh repo delete $ReviewOrg/$reviewRepoName --yes" -ForegroundColor White
        Write-Host '============================================================' -ForegroundColor Cyan
        Write-Host ''
    }
}
finally {
    Remove-Item $publishWorkspace -Recurse -Force -ErrorAction SilentlyContinue
}

# #269: surface Release-workflow failure as a non-zero exit code so release
# pipelines fail fast on a broken publish.
if ($script:ReleaseWorkflowFailed) {
    Write-Error 'Release workflow did not complete successfully; see warnings above.'
    exit 1
}

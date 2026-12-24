<#
.SYNOPSIS
    Front-door release/publish orchestrator for the dual-repo workflow.

.DESCRIPTION
    With no delivery switch this script only PREPARES a release. It touches
    nothing outside this repository and the clean-room folder:

      1. Load repo-local .env defaults.
      2. Resolve release tag, sanctioned public remote, and clean-room path.
      3. Validate version parity, then (unless skipped) the release preflight:
         pre-commit, typecheck, fast tests, dependency audits, licence notices.
      4. Optionally (-PushInternal) push the internal release branch and its
         annotated tag to the PRIVATE remote, verify refs, wait for checks.
      5. Build, then prepare the clean-room public snapshot from committed
         files and print what it contains and the exact next commands.

    It never deploys to a local install (#867): a public release has no
    reason to touch the operator's live server or its catalog database. Use
    scripts/deploy/deploy-local.ps1 yourself, separately, if you want that.

    Anything that reaches the PUBLIC mirror needs an explicit delivery switch
    (-CreatePR, -DirectPublish or -CreateReviewRepo) AND a confirmation: type
    the release tag when prompted, or pass -ConfirmPublic <tag> for a
    non-interactive run. The confirmation is checked before any other step.

    What the public mirror does with a tag (owner decision 2026-09-16, commit
    0c75900d): pushing tag vX.Y.Z to jagilber-org/index-server runs
    .github/workflows/release.yml, which publishes the package to npmjs.org
    under dist-tag @latest (a prerelease version such as 1.2.3-rc.1 goes to
    @next), creates the GitHub Release, pushes the Docker image and publishes
    MCP Registry metadata. There is no GitHub-only soak on a tag push. To
    publish without npm, do not push the tag; dispatch release.yml on main
    with release_channel=gh-only instead.

.PARAMETER CleanRoomPath
    Absolute path where the clean-room copy will be written. Defaults to
    CLEANROOM_PATH when set, otherwise a derived public-mirror sibling clone
    path for this repo.

.PARAMETER RemoteUrl
    Public mirror URL. Defaults to REMOTE_URL when set, otherwise the first
    sanctionedRemotes entry in .publish-config.json.

.PARAMETER Tag
    Release tag. Defaults to RELEASE_TAG when set, otherwise
    "v<package.json version>".

.PARAMETER PushInternal
    After preflight checks, push the internal release branch and the annotated
    release tag to -ReleaseRemote (the PRIVATE repo), verify the remote
    branch/tag refs, and wait for internal GitHub Actions checks unless
    -SkipInternalChecks is supplied. Create the tag first with
    `git tag -a <tag> -m "Release <tag>"`; a lightweight tag is refused because
    `git push --follow-tags` does not push it.

.PARAMETER DryRun
    Resolve defaults and print the planned commands without running checks,
    build, clean-room copy, push, or public delivery.

.PARAMETER SkipDeploy
    Accepted for compatibility and ignored: the release no longer deploys.

.PARAMETER CreatePR
    PUBLIC: push branch publish/<tag> to the public mirror and open a PR.
    The branch is publicly readable as soon as it is pushed.

.PARAMETER WaitForMerge
    With -CreatePR: wait for the PR merge, then create <tag> on the mirror,
    which starts release.yml and PUBLISHES TO NPM @latest.

.PARAMETER DirectPublish
    PUBLIC: force-push the snapshot to the mirror's main and push <tag>, which
    PUBLISHES TO NPM @latest. Subject to .publish-config.json allowDirectPublish.

.PARAMETER CreateReviewRepo
    Create a restricted review repository instead of touching the mirror.

.PARAMETER ConfirmPublic
    Non-interactive confirmation for a delivery switch. Must equal the release
    tag exactly (for example v1.50.0).

.EXAMPLE
    pwsh -NoProfile -File scripts\Invoke-ReleaseWorkflow.ps1
    # Prepare only: preflight, build, clean room. Nothing leaves this machine.

.EXAMPLE
    pwsh -NoProfile -File scripts\Invoke-ReleaseWorkflow.ps1 -DryRun

.EXAMPLE
    pwsh -NoProfile -File scripts\Invoke-ReleaseWorkflow.ps1 -SkipPreflight -SkipBuild -CreatePR -ConfirmPublic v1.50.0
    # Public: open the mirror PR from an already prepared clean room.
#>
[CmdletBinding(DefaultParameterSetName = 'Prepare')]
param(
    [string]$CleanRoomPath,
    [string]$RemoteUrl,
    [string]$Tag,
    [string]$ReleaseRemote = 'origin',
    [string]$ReleaseBranch = 'main',

    [switch]$SkipPreflight,
    [switch]$SkipBuild,
    # Compatibility no-op: the release no longer deploys to a local install (#867).
    [switch]$SkipDeploy,
    [switch]$SkipCleanRoom,
    [switch]$PushInternal,
    [switch]$SkipInternalChecks,
    [int]$InternalChecksTimeoutMinutes = 45,
    [switch]$DryRun,

    # Must equal -Tag to deliver to the public mirror without a prompt.
    [string]$ConfirmPublic,

    [Parameter(ParameterSetName = 'CreatePR')]
    [switch]$CreatePR,

    [Parameter(ParameterSetName = 'CreatePR')]
    [switch]$WaitForMerge,

    [Parameter(ParameterSetName = 'CreatePR')]
    [int]$WaitForMergeTimeoutMinutes = 60,

    [Parameter(ParameterSetName = 'DirectPublish')]
    [switch]$DirectPublish,

    [Parameter(ParameterSetName = 'CreateReviewRepo')]
    [switch]$CreateReviewRepo,

    [Parameter(ParameterSetName = 'CreateReviewRepo')]
    [string]$ReviewOrg
)

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
Set-Location $repoRoot

. (Join-Path $PSScriptRoot 'deploy\Load-RepoEnv.ps1') | Out-Null

function Write-Phase {
    param([Parameter(Mandatory)][string]$Title)

    Write-Host ''
    Write-Host ('=' * 72) -ForegroundColor Cyan
    Write-Host (" $Title") -ForegroundColor Cyan
    Write-Host ('=' * 72) -ForegroundColor Cyan
}

function Invoke-Step {
    param(
        [Parameter(Mandatory)][string]$Label,
        [Parameter(Mandatory)][scriptblock]$Action,
        [switch]$SkipWhenDryRun
    )

    Write-Host ''
    if ($DryRun -and $SkipWhenDryRun) {
        Write-Host "[publish] DRY RUN: would run $Label" -ForegroundColor DarkYellow
        return
    }

    Write-Host "[publish] $Label" -ForegroundColor Yellow
    $global:LASTEXITCODE = 0
    & $Action
    if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) {
        throw "[publish] FAILED: $Label (exit $LASTEXITCODE)"
    }
}

function Invoke-PreCommitReleasePreflight {
    $previousSkip = $env:SKIP
    try {
        $skipHooks = @()
        if ($previousSkip) {
            $skipHooks += $previousSkip -split ',' | Where-Object { $_ }
        }
        if ($skipHooks -notcontains 'no-commit-to-branch') {
            $skipHooks += 'no-commit-to-branch'
        }

        $env:SKIP = ($skipHooks | Select-Object -Unique) -join ','
        pre-commit run --all-files
    } finally {
        if ($null -eq $previousSkip) {
            Remove-Item Env:\SKIP -ErrorAction SilentlyContinue
        } else {
            $env:SKIP = $previousSkip
        }
    }
}

function Get-RequiredJson {
    param([Parameter(Mandatory)][string]$Path)

    if (-not (Test-Path $Path)) {
        throw "[publish] Required file not found: $Path"
    }
    return Get-Content $Path -Raw | ConvertFrom-Json
}

function Get-DeliveryMode {
    if ($CreatePR) { return 'CreatePR' }
    if ($DirectPublish) { return 'DirectPublish' }
    if ($CreateReviewRepo) { return 'CreateReviewRepo' }
    # No delivery switch: prepare only. Nothing is sent to the public mirror.
    return 'PrepareOnly'
}

function Test-ReachesPublic {
    param([Parameter(Mandatory)][string]$Mode)
    return $Mode -in @('CreatePR', 'DirectPublish')
}

function Test-PublishesToNpm {
    param([Parameter(Mandatory)][string]$Mode)
    return ($Mode -eq 'DirectPublish') -or ($Mode -eq 'CreatePR' -and $WaitForMerge)
}

function Write-NpmPublishWarning {
    param([Parameter(Mandatory)][string]$ReleaseTag)
    Write-Host ''
    Write-Host ('!' * 72) -ForegroundColor Red
    Write-Host " Pushing tag $ReleaseTag to the public mirror PUBLISHES TO NPM." -ForegroundColor Red
    Write-Host ' release.yml publishes @jagilber-org/index-server to npmjs.org @latest' -ForegroundColor Red
    Write-Host ' (prereleases go to @next), creates the GitHub Release, pushes the Docker' -ForegroundColor Red
    Write-Host ' image and publishes MCP Registry metadata. npm versions cannot be reused.' -ForegroundColor Red
    Write-Host ('!' * 72) -ForegroundColor Red
    Write-Host ''
}

function Confirm-PublicDelivery {
    param(
        [Parameter(Mandatory)][string]$Mode,
        [Parameter(Mandatory)][string]$ReleaseTag
    )
    if (-not (Test-ReachesPublic -Mode $Mode)) { return }
    Write-Host ''
    Write-Host "[publish] Delivery mode $Mode writes to the PUBLIC mirror $RemoteUrl." -ForegroundColor Yellow
    if ($Mode -eq 'CreatePR') {
        Write-Host "[publish]   It pushes branch publish/$ReleaseTag there (publicly readable at once) and opens a PR." -ForegroundColor Yellow
    }
    if (Test-PublishesToNpm -Mode $Mode) {
        Write-NpmPublishWarning -ReleaseTag $ReleaseTag
    } else {
        Write-Host "[publish]   It does not create $ReleaseTag. Creating that tag later publishes to npm @latest." -ForegroundColor Yellow
    }
    if ($ConfirmPublic) {
        if ($ConfirmPublic -cne $ReleaseTag) {
            throw "[publish] -ConfirmPublic '$ConfirmPublic' does not match the release tag '$ReleaseTag'. Nothing was done."
        }
        Write-Host "[publish] Public delivery confirmed by -ConfirmPublic $ConfirmPublic." -ForegroundColor Green
        return
    }
    if ($DryRun) {
        Write-Host "[publish] DRY RUN: a real run would ask you to type $ReleaseTag here (or pass -ConfirmPublic $ReleaseTag)." -ForegroundColor DarkYellow
        return
    }
    if (-not [Environment]::UserInteractive -or [Console]::IsInputRedirected) {
        throw "[publish] $Mode reaches the public mirror and needs confirmation. Re-run with -ConfirmPublic $ReleaseTag. Nothing was done."
    }
    $typed = Read-Host "Type $ReleaseTag to continue, anything else to stop"
    if ($typed -cne $ReleaseTag) {
        throw '[publish] Public delivery not confirmed. Nothing was done.'
    }
}

function Test-CleanGitTree {
    $currentBranch = git branch --show-current
    if ($LASTEXITCODE -ne 0) {
        throw '[publish] Unable to inspect current git branch.'
    }
    if ($currentBranch -ne $ReleaseBranch) {
        throw "[publish] Current branch is '$currentBranch', but release/publish must run from '$ReleaseBranch'. Use -ReleaseBranch only for an intentional alternate release branch."
    }

    $status = git status --porcelain=v1 --untracked-files=normal
    if ($LASTEXITCODE -ne 0) {
        throw '[publish] Unable to inspect git status.'
    }

    if ($status) {
        throw @"
[publish] Working tree is not clean. Commit, stash, or remove local changes before release/publish.

$($status -join "`n")
"@
    }
}

function Get-RemoteRef {
    param(
        [Parameter(Mandatory)][string]$RemoteName,
        [Parameter(Mandatory)][string]$RefPattern
    )

    $result = git ls-remote $RemoteName $RefPattern
    if ($LASTEXITCODE -ne 0) {
        throw "[publish] Unable to inspect remote ref '$RefPattern' on '$RemoteName'."
    }
    return @($result | Where-Object { $_ })
}

function Get-RemoteRefSha {
    param(
        [Parameter(Mandatory)][string]$RemoteName,
        [Parameter(Mandatory)][string]$RefPattern
    )

    $refs = @(Get-RemoteRef -RemoteName $RemoteName -RefPattern $RefPattern)
    if ($refs.Count -eq 0) {
        return $null
    }
    if ($refs.Count -gt 1) {
        throw "[publish] Remote ref '$RefPattern' on '$RemoteName' resolved to multiple refs."
    }
    $parts = $refs[0] -split '\s+'
    if ($parts.Count -lt 2 -or -not $parts[0]) {
        throw "[publish] Unable to parse remote ref '$RefPattern' on '$RemoteName': $($refs[0])"
    }
    return $parts[0].Trim()
}

function Get-LocalRefSha {
    param([Parameter(Mandatory)][string]$RefName)

    $sha = git rev-parse $RefName
    if ($LASTEXITCODE -ne 0 -or -not $sha) {
        throw "[publish] Unable to resolve local ref '$RefName'."
    }
    return $sha.Trim()
}

function Confirm-InternalPush {
    param(
        [Parameter(Mandatory)][string]$RemoteName,
        [Parameter(Mandatory)][string]$BranchName,
        [Parameter(Mandatory)][string]$ReleaseTag
    )

    Invoke-Step "verify $RemoteName/$BranchName matches local SHA" {
        $remoteBranchSha = Get-RemoteRefSha -RemoteName $RemoteName -RefPattern "refs/heads/$BranchName"
        if (-not $remoteBranchSha) {
            throw "[publish] Internal push verification failed: refs/heads/$BranchName not found on $RemoteName."
        }
        $localBranchSha = Get-LocalRefSha -RefName "refs/heads/$BranchName"
        if ($remoteBranchSha -ne $localBranchSha) {
            throw "[publish] Internal push verification failed: refs/heads/$BranchName on $RemoteName is $remoteBranchSha, expected local $localBranchSha."
        }
        Write-Host "[publish] Verified internal branch ref SHA: $remoteBranchSha" -ForegroundColor Green
    } -SkipWhenDryRun

    Invoke-Step "verify $RemoteName tag $ReleaseTag matches local SHA" {
        $remoteTagSha = Get-RemoteRefSha -RemoteName $RemoteName -RefPattern "refs/tags/$ReleaseTag"
        if (-not $remoteTagSha) {
            throw "[publish] Internal push verification failed: refs/tags/$ReleaseTag not found on $RemoteName."
        }
        $localTagSha = Get-LocalRefSha -RefName "refs/tags/$ReleaseTag"
        if ($remoteTagSha -ne $localTagSha) {
            throw "[publish] Internal push verification failed: refs/tags/$ReleaseTag on $RemoteName is $remoteTagSha, expected local $localTagSha."
        }
        Write-Host "[publish] Verified internal tag ref SHA: $remoteTagSha" -ForegroundColor Green
    } -SkipWhenDryRun
}

function Wait-InternalChecks {
    param(
        [Parameter(Mandatory)][string]$BranchName,
        [Parameter(Mandatory)][string]$CommitSha,
        [Parameter(Mandatory)][int]$TimeoutMinutes
    )

    Invoke-Step "wait for internal GitHub Actions checks on $CommitSha" {
        if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
            throw '[publish] gh CLI is required to wait for internal checks. Install gh, authenticate, or use -SkipInternalChecks for an intentional manual check handoff.'
        }

        $repo = gh repo view --json nameWithOwner --jq '.nameWithOwner'
        if ($LASTEXITCODE -ne 0 -or -not $repo) {
            throw '[publish] Unable to resolve GitHub repository with gh repo view.'
        }
        $repo = $repo.Trim()
        $deadline = (Get-Date).AddMinutes($TimeoutMinutes)
        $seenRun = $false

        while ((Get-Date) -lt $deadline) {
            $runsJson = gh run list --repo $repo --branch $BranchName --commit $CommitSha --limit 50 --json databaseId,conclusion,name,status,url
            if ($LASTEXITCODE -ne 0) {
                throw '[publish] Unable to list GitHub Actions runs for the internal release commit.'
            }

            $runs = @()
            if ($runsJson) {
                $runs = @($runsJson | ConvertFrom-Json)
            }

            if ($runs.Count -eq 0) {
                Write-Host '[publish] Waiting for internal GitHub Actions runs to appear...' -ForegroundColor DarkYellow
                Start-Sleep -Seconds 30
                continue
            }

            $seenRun = $true
            $active = @($runs | Where-Object { $_.status -in @('queued', 'in_progress', 'waiting', 'requested', 'pending') })
            $failed = @($runs | Where-Object { $_.status -eq 'completed' -and $_.conclusion -notin @('success', 'skipped', 'neutral') })

            if ($failed.Count -gt 0) {
                $summary = ($failed | ForEach-Object { "$($_.name): $($_.conclusion) $($_.url)" }) -join "`n"
                throw "[publish] Internal GitHub Actions checks failed:`n$summary"
            }

            if ($active.Count -eq 0) {
                Write-Host "[publish] Internal GitHub Actions checks completed for $CommitSha." -ForegroundColor Green
                return
            }

            Write-Host "[publish] Waiting for $($active.Count) internal check run(s) to complete..." -ForegroundColor DarkYellow
            Start-Sleep -Seconds 30
        }

        if (-not $seenRun) {
            throw "[publish] Timed out after $TimeoutMinutes minute(s) waiting for internal GitHub Actions runs to appear."
        }
        throw "[publish] Timed out after $TimeoutMinutes minute(s) waiting for internal GitHub Actions checks to complete."
    } -SkipWhenDryRun
}

function Invoke-HumanPublish {
    $publishArgs = @{
        SourcePath = $CleanRoomPath
        RemoteUrl  = $RemoteUrl
        Tag        = $Tag
        # Confirm-PublicDelivery already required the operator to type the tag
        # (or pass -ConfirmPublic) before any step ran, so Publish-ToMirror's
        # ConfirmImpact='High' prompt would only ask the same question again.
        Confirm    = $false
    }

    if ($CreatePR) {
        $publishArgs['CreatePR'] = $true
        if ($WaitForMerge) {
            $publishArgs['WaitForMerge'] = $true
            $publishArgs['WaitForMergeTimeoutMinutes'] = $WaitForMergeTimeoutMinutes
        }
    } elseif ($DirectPublish) {
        $publishArgs['DirectPublish'] = $true
    } elseif ($CreateReviewRepo) {
        $publishArgs['CreateReviewRepo'] = $true
        if ($ReviewOrg) {
            $publishArgs['ReviewOrg'] = $ReviewOrg
        }
    } else {
        throw '[publish] Invoke-HumanPublish called without a delivery switch.'
    }

    $publishScript = Join-Path $PSScriptRoot 'Publish-ToMirror.ps1'
    if (Test-PublishesToNpm -Mode (Get-DeliveryMode)) {
        Write-NpmPublishWarning -ReleaseTag $Tag
    }
    Invoke-Step "HUMAN ONLY - Publish-ToMirror.ps1 ($((Get-DeliveryMode)))" ({
        & $publishScript @publishArgs
    }.GetNewClosure()) -SkipWhenDryRun
}

Write-Phase 'Phase 0: Resolve release/publish inputs'

if (-not $Tag) {
    if ($env:RELEASE_TAG) {
        $Tag = $env:RELEASE_TAG
        Write-Host "[publish] Tag defaulted to $Tag (.env RELEASE_TAG)"
    } else {
        $packageJson = Get-RequiredJson (Join-Path $repoRoot 'package.json')
        $Tag = "v$($packageJson.version)"
        Write-Host "[publish] Tag defaulted to $Tag (package.json version)"
    }
}

if (-not $RemoteUrl) {
    if ($env:REMOTE_URL) {
        $RemoteUrl = $env:REMOTE_URL
        Write-Host "[publish] RemoteUrl defaulted to $RemoteUrl (.env REMOTE_URL)"
    } else {
        $publishConfigPath = Join-Path $repoRoot '.publish-config.json'
        $publishConfig = Get-RequiredJson $publishConfigPath
        if ($publishConfig.sanctionedRemotes.Count -gt 0) {
            $RemoteUrl = $publishConfig.sanctionedRemotes[0]
            Write-Host "[publish] RemoteUrl defaulted to $RemoteUrl (.publish-config.json)"
        }
        if (-not $RemoteUrl) {
            throw '[publish] RemoteUrl not provided and not found in .env / .publish-config.json'
        }
    }
}

if (-not $CleanRoomPath) {
    if ($env:CLEANROOM_PATH) {
        $CleanRoomPath = $env:CLEANROOM_PATH
        Write-Host "[publish] CleanRoomPath defaulted to $CleanRoomPath (.env CLEANROOM_PATH)"
    } else {
        $workspaceParent = Split-Path -Parent $repoRoot
        $workspaceGrandparent = Split-Path -Parent $workspaceParent
        $CleanRoomPath = Join-Path (Join-Path $workspaceGrandparent 'jagilber-org') 'index-server'
        Write-Host "[publish] CleanRoomPath defaulted to $CleanRoomPath (canonical clean-room location for this repo)"
    }
}

$deliveryMode = Get-DeliveryMode
Write-Host "[publish] Delivery mode: $deliveryMode"
# Checked before every other step so a refusal costs nothing (#867, SR-12).
Confirm-PublicDelivery -Mode $deliveryMode -ReleaseTag $Tag

$packageManifest = Get-RequiredJson (Join-Path $repoRoot 'package.json')
$serverManifest = Get-RequiredJson (Join-Path $repoRoot 'server.json')
$expectedVersion = $Tag -replace '^v', ''
if ($packageManifest.version -ne $expectedVersion) {
    throw "[publish] package.json version ($($packageManifest.version)) does not match -Tag $Tag (expected $expectedVersion)."
}
if ($serverManifest.version -ne $expectedVersion) {
    throw "[publish] server.json version ($($serverManifest.version)) does not match -Tag $Tag (expected $expectedVersion)."
}
Write-Host "[publish] Version parity OK: package.json=$($packageManifest.version) server.json=$($serverManifest.version) tag=$Tag" -ForegroundColor Green

if (-not $DryRun) {
    Test-CleanGitTree
}

Write-Phase 'Phase 1: Release preflight'

if ($SkipPreflight) {
    Write-Host '[publish] Skipping preflight (-SkipPreflight specified)'
} else {
    if (-not (Get-Command pre-commit -ErrorAction SilentlyContinue)) {
        if ($DryRun) {
            Write-Host '[publish] pre-commit not on PATH; skipping availability check in -DryRun mode.' -ForegroundColor DarkYellow
        } else {
            throw '[publish] pre-commit is required for release preflight but was not found on PATH.'
        }
    }

    Invoke-Step 'pre-commit run --all-files (skip no-commit-to-branch)' { Invoke-PreCommitReleasePreflight } -SkipWhenDryRun
    Invoke-Step 'npm run check:version-parity' { npm run check:version-parity } -SkipWhenDryRun
    Invoke-Step 'npm run typecheck' { npm run typecheck } -SkipWhenDryRun
    # Release gates (#867, SR-02): release.yml publishes a tarball, which skips
    # prepublishOnly, so the audits run explicitly here and in release.yml.
    Invoke-Step 'npm run audit (lockfile, prod, high+)' { npm run audit } -SkipWhenDryRun
    Invoke-Step 'npm run audit:consumer (packed tarball, no overrides)' { npm run audit:consumer } -SkipWhenDryRun
    Invoke-Step 'npm run validate:npm-files (licence notices current)' { npm run validate:npm-files } -SkipWhenDryRun
    Invoke-Step 'npm run test:fast' { npm run test:fast } -SkipWhenDryRun
}

Write-Phase 'Phase 2: Internal release push'

if ($PushInternal) {
    if (-not $DryRun) {
        $tagType = git cat-file -t "refs/tags/$Tag" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $tagType) {
            throw "[publish] Tag $Tag does not exist locally. Create it on the release commit first: git tag -a $Tag -m 'Release $Tag'"
        }
        if ($tagType.Trim() -ne 'tag') {
            throw "[publish] Tag $Tag is a lightweight tag. git push --follow-tags pushes only annotated tags. Recreate it: git tag -d $Tag; git tag -a $Tag -m 'Release $Tag'"
        }
    }
    Invoke-Step "git push $ReleaseRemote $ReleaseBranch --follow-tags" {
        git push $ReleaseRemote $ReleaseBranch --follow-tags
    } -SkipWhenDryRun

    Confirm-InternalPush -RemoteName $ReleaseRemote -BranchName $ReleaseBranch -ReleaseTag $Tag

    if ($SkipInternalChecks) {
        Write-Host '[publish] Skipping internal GitHub Actions wait (-SkipInternalChecks specified). Verify internal checks manually before public delivery.' -ForegroundColor DarkYellow
    } else {
        $headSha = git rev-parse HEAD
        if ($LASTEXITCODE -ne 0 -or -not $headSha) {
            throw '[publish] Unable to resolve HEAD SHA for internal check wait.'
        }
        Wait-InternalChecks -BranchName $ReleaseBranch -CommitSha $headSha.Trim() -TimeoutMinutes $InternalChecksTimeoutMinutes
    }
} else {
    Write-Host "[publish] Internal push not requested. Add -PushInternal after review to push $ReleaseBranch and tags to $ReleaseRemote, verify refs, and wait for internal checks."
}

Write-Phase 'Phase 3: Build'

if ($SkipBuild) {
    Write-Host '[publish] Skipping build (-SkipBuild specified)'
} else {
    Invoke-Step 'npm run build' { npm run build } -SkipWhenDryRun
}

# A public release does not deploy to the operator's local install (#867):
# `deploy-local.ps1 -Overwrite` used to run here and deleted the install's
# data/ folder, including the SQLite catalog. Deploy separately if wanted.
if ($SkipDeploy) {
    Write-Host '[publish] -SkipDeploy is no longer needed: the release never deploys locally.' -ForegroundColor DarkGray
}

Write-Phase 'Phase 4: Prepare clean-room public snapshot'

if ($SkipCleanRoom) {
    Write-Host '[publish] Skipping clean-room generation (-SkipCleanRoom specified)'
} else {
    Invoke-Step "New-CleanRoomCopy.ps1 -LocalPath '$CleanRoomPath' -RemoteUrl '$RemoteUrl' -Tag $Tag -Force" {
        pwsh -NoProfile -File (Join-Path $PSScriptRoot 'New-CleanRoomCopy.ps1') `
            -LocalPath $CleanRoomPath `
            -RemoteUrl $RemoteUrl `
            -Tag $Tag `
            -MatchRemoteRef "$ReleaseRemote/$ReleaseBranch" `
            -Force
    } -SkipWhenDryRun
}

$manifestPath = Join-Path $CleanRoomPath '.publish-manifest.json'
if (-not $DryRun) {
    if (-not (Test-Path $manifestPath)) {
        throw "[publish] Clean-room manifest missing at $manifestPath"
    }

    $manifest = Get-RequiredJson $manifestPath
    Write-Host ''
    Write-Host 'Clean room ready:' -ForegroundColor Green
    Write-Host "  Path        : $CleanRoomPath"
    Write-Host "  Files       : $($manifest.fileCount)"
    Write-Host "  Content hash: $($manifest.contentHash)"
    Write-Host "  Manifest    : $manifestPath"
}

Write-Phase 'Phase 5: Public mirror delivery'

$mirrorRepo = $null
if ($RemoteUrl -match 'github\.com[:/]+([^/]+/[^/.]+)') {
    $mirrorRepo = $Matches[1]
}

if ($deliveryMode -eq 'PrepareOnly') {
    Write-Host '[publish] Prepare only: nothing was sent to the public mirror, nothing was tagged or published.' -ForegroundColor Green
    Write-Host ''
    Write-Host 'Next, when the clean room above has been reviewed:' -ForegroundColor White
    Write-Host "  1. Open the public mirror PR (pushes branch publish/$Tag to the PUBLIC repo):" -ForegroundColor White
    Write-Host "       pwsh -NoProfile -File scripts\Invoke-ReleaseWorkflow.ps1 -SkipPreflight -SkipBuild -CreatePR -ConfirmPublic $Tag" -ForegroundColor Yellow
    Write-Host "  2. Review and merge that PR on $mirrorRepo." -ForegroundColor White
    Write-Host "  3. Create $Tag on the mirror merge commit. THIS PUBLISHES TO NPM $(if ($Tag -match '-') { '@next' } else { '@latest' }):" -ForegroundColor White
    Write-Host "       `$sha = gh pr view <PR#> --repo $mirrorRepo --json mergeCommit --jq .mergeCommit.oid" -ForegroundColor Yellow
    Write-Host "       gh api -X POST repos/$mirrorRepo/git/refs -f ref='refs/tags/$Tag' -f sha=`$sha" -ForegroundColor Yellow
    Write-Host "     (or add -WaitForMerge to step 1 to have the script create the tag after the merge)" -ForegroundColor DarkGray
} else {
    Write-Host "Public delivery mode is $deliveryMode. Publish-ToMirror.ps1 enforces its own gates (manifest hash, sanctioned remote)." -ForegroundColor Yellow
    Invoke-HumanPublish
}

if ($DryRun) {
    Write-Host ''
    Write-Host '[publish] Dry run complete. No checks, build, clean-room copy, push, or public delivery was executed.' -ForegroundColor Green
}

Write-Phase 'What a mirror tag does'
Write-Host "Mirror repo    : $mirrorRepo" -ForegroundColor Cyan
Write-Host "Tag            : $Tag" -ForegroundColor Cyan
Write-Host ''
Write-Host "Pushing $Tag to the mirror runs release.yml, which publishes to npmjs.org:" -ForegroundColor White
Write-Host '  clean version (1.50.0)       -> npm dist-tag @latest  (every `npm i -g @jagilber-org/index-server`)' -ForegroundColor White
Write-Host '  prerelease (1.50.0-rc.1)     -> npm dist-tag @next' -ForegroundColor White
Write-Host 'This is intentional (owner decision 2026-09-16, commit 0c75900d): npm had fallen months behind' -ForegroundColor DarkGray
Write-Host 'while tag pushes were GitHub-only. To release without npm, do not push the tag; dispatch on main' -ForegroundColor DarkGray
Write-Host '(the GitHub Release then creates the tag with the workflow token, which starts no further run):' -ForegroundColor DarkGray
if ($mirrorRepo) {
    Write-Host "  gh workflow run release.yml -R $mirrorRepo --ref main -f dry_run=false -f release_channel=gh-only" -ForegroundColor White
}

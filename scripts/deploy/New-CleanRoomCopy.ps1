<#
.SYNOPSIS
    Prepare a clean-room copy of a repository for public mirror review.

.DESCRIPTION
    Exports the COMMITTED tree of -Ref (default HEAD) with `git archive` into a
    temporary directory (#867): untracked, gitignored and uncommitted files on
    disk never enter the clean room. It then strips private paths listed in
    .publish-exclude (read from the same commit), removes known-sensitive dotfiles (preserving essential ones like
    .gitignore and .gitattributes), verifies no forbidden artifacts remain, runs the
    PII hook on cleaned content, and copies the result to a local directory for review.

    This script performs NO remote operations. It is safe for agents and automation
    to invoke. The output directory can then be reviewed manually or passed to
    Publish-ToMirror.ps1 for remote delivery.

    Emits a .publish-manifest.json in the output directory containing a content hash,
    file inventory, and scan results for integrity verification by downstream tools.

.PARAMETER LocalPath
    Local directory to copy cleaned content to. Defaults to ../repo-name-public or
    a path derived from -RemoteUrl if provided.

.PARAMETER RemoteUrl
    Optional URL of the intended public mirror. Used only to derive a default LocalPath
    (e.g., ../org/repo). No remote operations are performed.

.PARAMETER Tag
    Git tag to record in the publish manifest (e.g., 'v1.0.0').

.PARAMETER Ref
    Commit-ish to publish (default HEAD). The clean room is exactly the files
    committed at this ref, minus .publish-exclude.

.PARAMETER MatchRemoteRef
    '<remote>/<branch>' (for example 'origin/main'). The script asks that remote for
    the branch tip and refuses unless -Ref is exactly that commit. Use it for a
    release: a local clone that is behind, or carries commits that were never
    pushed, would otherwise be published under the release tag. The release
    wrapper always passes it.

.PARAMETER DryRun
    Performs all steps except the final copy to LocalPath. Temp directory is preserved.

.PARAMETER Force
    Skips confirmation prompts for local operations.

.PARAMETER ForbiddenPaths
    Additional paths to verify are absent after stripping. Merged with built-in defaults.

.EXAMPLE
    .\New-CleanRoomCopy.ps1
    # Copies cleaned content to ../repo-name-public

.EXAMPLE
    .\New-CleanRoomCopy.ps1 -RemoteUrl 'https://github.com/org/repo.git' -Tag v1.0.0
    # Copies cleaned content to ../org/repo with tag recorded in manifest

.EXAMPLE
    .\New-CleanRoomCopy.ps1 -DryRun
    # Runs all checks but skips final copy; temp dir preserved for inspection
#>
[CmdletBinding(SupportsShouldProcess)]
param(
    [string]$LocalPath,

    [string]$RemoteUrl,

    [string]$Tag,

    [string]$Ref = 'HEAD',

    [string]$MatchRemoteRef,

    [switch]$DryRun,

    [switch]$Force,

    [string[]]$ForbiddenPaths
)

$ErrorActionPreference = 'Stop'

# Resolve repo root via git
$repoRoot = & git rev-parse --show-toplevel 2>$null
if (-not $repoRoot -or $LASTEXITCODE -ne 0) {
    Write-Error 'Not inside a git repository. Run this script from within the source repo.'
    return
}
$repoRoot = $repoRoot.Trim()
$repoName = Split-Path $repoRoot -Leaf

function Test-PublishExcludeMatch {
    param(
        [Parameter(Mandatory)]
        [string]$RelativePath,

        [Parameter(Mandatory)]
        [string[]]$ExcludePatterns
    )

    $normalizedPath = $RelativePath.Replace('\', '/')
    if ($normalizedPath.StartsWith('./')) {
        $normalizedPath = $normalizedPath.Substring(2)
    }
    foreach ($pattern in $ExcludePatterns) {
        $normalizedPattern = $pattern.Replace('\', '/')
        if ($normalizedPattern.EndsWith('/')) {
            if ($normalizedPath.StartsWith($normalizedPattern) -or "$normalizedPath/" -eq $normalizedPattern) {
                return $true
            }
            continue
        }

        if ($normalizedPattern.EndsWith('*')) {
            if ($normalizedPath.StartsWith($normalizedPattern.Substring(0, $normalizedPattern.Length - 1))) {
                return $true
            }
            continue
        }

        if ($normalizedPath -eq $normalizedPattern) {
            return $true
        }
    }

    return $false
}

function Copy-PublishContent {
    param(
        [Parameter(Mandatory)]
        [string]$SourceRoot,

        [Parameter(Mandatory)]
        [string]$CurrentSource,

        [Parameter(Mandatory)]
        [string]$DestinationRoot,

        [Parameter(Mandatory)]
        [string[]]$ExcludePatterns,

        [Parameter(Mandatory)]
        [string[]]$PrivateRootDotItems
    )

    $isRoot = [System.IO.Path]::GetFullPath($CurrentSource) -eq [System.IO.Path]::GetFullPath($SourceRoot)
    foreach ($entry in Get-ChildItem -LiteralPath $CurrentSource -Force) {
        if ($entry.Name -eq '.git') {
            continue
        }

        if ($isRoot -and $entry.Name.StartsWith('.') -and $entry.Name -in $PrivateRootDotItems) {
            continue
        }

        $relativePath = [System.IO.Path]::GetRelativePath($SourceRoot, $entry.FullName).Replace('\', '/')
        if (Test-PublishExcludeMatch -RelativePath $relativePath -ExcludePatterns $ExcludePatterns) {
            continue
        }

        $destinationPath = Join-Path $DestinationRoot $relativePath
        if ($entry.PSIsContainer) {
            New-Item -ItemType Directory -Path $destinationPath -Force | Out-Null
            Copy-PublishContent -SourceRoot $SourceRoot `
                -CurrentSource $entry.FullName `
                -DestinationRoot $DestinationRoot `
                -ExcludePatterns $ExcludePatterns `
                -PrivateRootDotItems $PrivateRootDotItems
            continue
        }

        $destinationParent = Split-Path $destinationPath -Parent
        if ($destinationParent -and -not (Test-Path $destinationParent)) {
            New-Item -ItemType Directory -Path $destinationParent -Force | Out-Null
        }
        Copy-Item -LiteralPath $entry.FullName -Destination $destinationPath -Force
    }
}

function Get-LeakedPublishArtifacts {
    param(
        [Parameter(Mandatory)]
        [string]$Path,

        [Parameter(Mandatory)]
        [string[]]$ForbiddenItems,

        [Parameter(Mandatory)]
        [string[]]$PrivateRootDotItems
    )

    $found = @()
    foreach ($name in $ForbiddenItems) {
        if (Test-Path (Join-Path $Path $name)) {
            $found += $name
        }
    }

    foreach ($entry in Get-ChildItem -LiteralPath $Path -Force) {
        if ($entry.Name.StartsWith('.') -and $entry.Name -in $PrivateRootDotItems) {
            $found += $entry.Name
        }
    }

    return $found | Sort-Object -Unique
}

# Resolve the commit being published (the clean room is built from it, not the disk).
$commitSha = (& git -C $repoRoot rev-parse --verify "$Ref^{commit}" 2>$null)
if (-not $commitSha -or $LASTEXITCODE -ne 0) {
    Write-Error "Cannot resolve -Ref '$Ref' to a commit."
    return
}
$commitSha = $commitSha.Trim()

if ($MatchRemoteRef) {
    $slash = $MatchRemoteRef.IndexOf('/')
    if ($slash -lt 1 -or $slash -eq $MatchRemoteRef.Length - 1) {
        [Console]::Error.WriteLine("-MatchRemoteRef must be '<remote>/<branch>', for example 'origin/main'. Got '$MatchRemoteRef'.")
        exit 2
    }
    $matchRemote = $MatchRemoteRef.Substring(0, $slash)
    $matchBranch = $MatchRemoteRef.Substring($slash + 1)
    $remoteLine = & git -C $repoRoot ls-remote $matchRemote "refs/heads/$matchBranch" 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $remoteLine) {
        [Console]::Error.WriteLine("Cannot read refs/heads/$matchBranch from remote '$matchRemote', so the release commit cannot be checked against it. Nothing was prepared.")
        exit 2
    }
    $remoteSha = (@($remoteLine)[0] -split '\s+')[0].Trim()
    if ($remoteSha -ne $commitSha) {
        [Console]::Error.WriteLine("The commit to publish ($commitSha, from -Ref '$Ref') is not the tip of $MatchRemoteRef ($remoteSha). " +
            "Nothing was prepared. Update this clone (git fetch $matchRemote; git merge --ff-only $matchRemote/$matchBranch) or push the missing commits, then run again.")
        exit 2
    }
    Write-Host "Release commit $commitSha is the tip of $MatchRemoteRef."
}

$dirty = & git -C $repoRoot status --porcelain=v1 --untracked-files=normal
if ($dirty) {
    Write-Warning "Working tree has uncommitted or untracked changes. They are NOT published: the clean room is built from commit $commitSha."
}

# Default local path: derive from RemoteUrl org/repo when available
if (-not $LocalPath) {
    if ($RemoteUrl -match 'github\.com[/:]([^/]+)/([^/.]+)') {
        $urlOrg = $matches[1]
        $urlRepo = $matches[2]
        $grandParent = Split-Path (Split-Path $repoRoot -Parent) -Parent
        $LocalPath = Join-Path $grandParent $urlOrg $urlRepo
    }
    else {
        $LocalPath = Join-Path (Split-Path $repoRoot -Parent) "$repoName-public"
    }
}

# --- Read .publish-exclude from the commit being published ---
$excludeContent = & git -C $repoRoot show "${commitSha}:.publish-exclude" 2>$null
if ($LASTEXITCODE -ne 0 -or $null -eq $excludeContent) {
    Write-Error ".publish-exclude is not committed at $commitSha. Copy .publish-exclude.example, customize and commit it."
    return
}

# Every entry must match a committed path or name a gitignored one (#867):
# a stale entry means a file moved and is now published by accident.
$excludeCheck = Join-Path $repoRoot 'scripts/governance/check-publish-exclude.mjs'
if (Test-Path $excludeCheck) {
    $checkOut = & node $excludeCheck --ref $commitSha 2>&1
    $checkOut | ForEach-Object { Write-Host $_ }
    if ($LASTEXITCODE -ne 0) {
        Write-Error ".publish-exclude has stale entries at $commitSha (see above). Fix them before publishing."
        return
    }
}

$excludePatterns = @($excludeContent) |
    Where-Object { $_ -and -not $_.StartsWith('#') } |
    ForEach-Object { $_.Trim() } |
    Where-Object { $_ }

Write-Host "Exclusion patterns: $($excludePatterns -join ', ')"

# --- Create temp directory ---
$tempDir = Join-Path ([System.IO.Path]::GetTempPath()) "publish-$repoName-$(Get-Date -Format 'yyyyMMddHHmmss')"
Write-Host "Copying repo to $tempDir ..."
$script:cleanRoomTempDir = $tempDir
$script:preserveCleanRoomTemp = $false
trap {
    if ($script:cleanRoomTempDir -and -not $script:preserveCleanRoomTemp -and (Test-Path $script:cleanRoomTempDir)) {
        Remove-Item $script:cleanRoomTempDir -Recurse -Force -ErrorAction SilentlyContinue
    }
    throw
}

# Export the committed tree (#867, SR-14), then copy it into the clean room with
# the same include/exclude semantics as publish-direct-to-remote.cjs: strip
# only known private root dot-items and defer all other selection to
# .publish-exclude. Nothing on disk outside the commit can enter.
$privateRootDotItems = @(
    '.certs', '.codeql', '.copilot', '.devsandbox', '.env', '.private', '.specify', '.squad',
    '.squad-templates', '.vscode', '.publish-exclude'
)
$exportDir = "$tempDir-export"
# zip, not tar: a GNU tar earlier on PATH (Git Bash) reads 'C:\...' as host:path.
# The repo has no symlinks or executable-bit files (git ls-files -s), so zip loses nothing.
$exportTar = "$tempDir-export.zip"
New-Item -ItemType Directory -Path $exportDir -Force | Out-Null
try {
    & git -C $repoRoot archive --format=zip -o $exportTar $commitSha
    if ($LASTEXITCODE -ne 0) { throw "git archive $commitSha failed (exit $LASTEXITCODE)." }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($exportTar, $exportDir)

    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    Copy-PublishContent -SourceRoot $exportDir `
        -CurrentSource $exportDir `
        -DestinationRoot $tempDir `
        -ExcludePatterns $excludePatterns `
        -PrivateRootDotItems $privateRootDotItems
} finally {
    Remove-Item -LiteralPath $exportTar -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $exportDir -Recurse -Force -ErrorAction SilentlyContinue
}

# --- Verify no forbidden artifacts remain ---
$builtinForbidden = @(
    '.specify', 'specs', 'state', 'logs', 'backups',
    'feedback', 'governance', 'memory', 'metrics',
    'snapshots', 'tmp', 'test-results', 'coverage',
    'seed', 'instructions', 'devinstructions', 'NVIDIA Corporation',
    '.private', '.env', '.certs', '.devsandbox', '.squad', '.squad-templates',
    'templates', 'data', 'node_modules', 'scripts/.env',
    'scripts/.env.generated', 'scripts/.vscode'
)
$allForbidden = $builtinForbidden
if ($ForbiddenPaths) {
    $allForbidden += $ForbiddenPaths
}

$leaked = @(Get-LeakedPublishArtifacts -Path $tempDir -ForbiddenItems $allForbidden -PrivateRootDotItems $privateRootDotItems)

if ($leaked.Count -gt 0) {
    Write-Error "Leaked forbidden artifacts detected: $($leaked -join ', '). Aborting."
    Remove-Item $tempDir -Recurse -Force
    return
}

Write-Host 'Verify complete: no leaked artifacts or dotfiles found.'

# --- Run PII scan on cleaned content ---
$piiScanPassed = $false
$piiCandidates = @(
    (Join-Path $repoRoot 'hooks' 'check-pii.ps1'),
    (Join-Path $repoRoot 'scripts' 'check-pii.ps1'),
    (Join-Path $repoRoot 'scripts' 'pre-commit.ps1'),
    (Join-Path $repoRoot 'scripts' 'hooks' 'pre-commit.ps1'),
    (Join-Path $repoRoot 'scripts' 'hooks' 'pre-commit.mjs')
)
$piiScript = $piiCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if ($piiScript) {
    Write-Host "Running PII scan on cleaned content ($piiScript)..."
    $stagedFiles = Get-ChildItem -Path $tempDir -Recurse -File -Force | Where-Object {
        $_.Extension -in '.ps1', '.md', '.json', '.yml', '.yaml', '.txt', '.xml', '.csv',
                         '.js', '.ts', '.cs', '.csproj', '.sln', '.bicep', '.tf'
    } | Where-Object {
        # Skip vendor/minified files
        $_.Name -notmatch '\.(min|bundled)\.(js|css)$'
    } | Select-Object -ExpandProperty FullName
    if ($stagedFiles) {
        $previousDotenv = $env:INDEX_SERVER_PRECOMMIT_DOTENV
        $env:INDEX_SERVER_PRECOMMIT_DOTENV = Join-Path $repoRoot '.env'
        try {
            if ([System.IO.Path]::GetExtension($piiScript) -eq '.mjs') {
                $piiResult = & node $piiScript @stagedFiles 2>&1
            }
            else {
                $piiResult = & $piiScript @stagedFiles 2>&1
            }
        }
        finally {
            if ($null -eq $previousDotenv) {
                Remove-Item Env:INDEX_SERVER_PRECOMMIT_DOTENV -ErrorAction SilentlyContinue
            }
            else {
                $env:INDEX_SERVER_PRECOMMIT_DOTENV = $previousDotenv
            }
        }
        if ($LASTEXITCODE -ne 0) {
            Write-Error "PII scan FAILED. Fix flagged content before publishing.`n$($piiResult | Out-String)"
            Remove-Item $tempDir -Recurse -Force
            return
        }
        $piiScanPassed = $true
        Write-Host 'PII scan passed.' -ForegroundColor Green
    }
    else {
        $piiScanPassed = $true
        Write-Host 'No scannable files found ΓÇö PII scan skipped.'
    }
}
else {
    $searchedPaths = $piiCandidates | ForEach-Object { $_.Substring($repoRoot.Length + 1) -replace '\\', '/' }
    Write-Warning "PII scan script not found. Searched: $($searchedPaths -join ', ') - skipping."
}

# --- Compute content hash for integrity verification ---
Write-Host 'Computing content hash...'
$allFiles = @(Get-ChildItem -Path $tempDir -Recurse -File -Force | Sort-Object { $_.FullName.Substring($tempDir.Length) })
$sha256 = [System.Security.Cryptography.SHA256]::Create()
$hashStream = [System.IO.MemoryStream]::new()

foreach ($file in $allFiles) {
    $relativePath = $file.FullName.Substring($tempDir.Length).TrimStart('\', '/').Replace('\', '/')
    # Hash: relative path + file bytes
    $pathBytes = [System.Text.Encoding]::UTF8.GetBytes($relativePath)
    $hashStream.Write($pathBytes, 0, $pathBytes.Length)
    $fileBytes = [System.IO.File]::ReadAllBytes($file.FullName)
    $hashStream.Write($fileBytes, 0, $fileBytes.Length)
}

$hashStream.Position = 0
$contentHashBytes = $sha256.ComputeHash($hashStream)
$contentHash = [BitConverter]::ToString($contentHashBytes).Replace('-', '').ToLowerInvariant()
$hashStream.Dispose()
$sha256.Dispose()

Write-Host "Content hash: $contentHash"

# --- Write publish manifest ---
$manifest = @{
    manifestVersion        = 3
    source                 = 'git-archive'
    sourceRepo             = $repoName
    preparedAt             = (Get-Date).ToUniversalTime().ToString('o')
    commitSha              = $commitSha
    tag                    = if ($Tag) { $Tag } else { $null }
    fileCount              = $allFiles.Count
    contentHash            = $contentHash
    piiScanPassed          = $piiScanPassed
    forbiddenArtifactCheck = 'passed'
}

$manifestJson = $manifest | ConvertTo-Json -Depth 4
$manifestPath = Join-Path $tempDir '.publish-manifest.json'
Set-Content -Path $manifestPath -Value $manifestJson -Encoding utf8

# --- Delivery: local copy only ---
if ($DryRun) {
    Write-Host "[DRY RUN] Would copy cleaned content to $LocalPath"
    Write-Host "[DRY RUN] Temp directory preserved at: $tempDir"
    Write-Host "[DRY RUN] Manifest: $manifestPath"
    $script:preserveCleanRoomTemp = $true
    return
}

if (-not (Test-Path $LocalPath)) {
    New-Item -ItemType Directory -Path $LocalPath -Force | Out-Null
    Write-Host "Created local target directory: $LocalPath"
}

if (Get-Command robocopy -ErrorAction SilentlyContinue) {
    $robocopyOutput = & robocopy $tempDir $LocalPath /MIR /XD .git /NJH /NJS /NP
    if ($LASTEXITCODE -ge 8) {
        Write-Error "Robocopy failed with exit code $LASTEXITCODE`n$($robocopyOutput | Out-String)"
        Remove-Item $tempDir -Recurse -Force -ErrorAction SilentlyContinue
        return
    }
    $global:LASTEXITCODE = 0
}
else {
    Copy-Item -Path "$tempDir\*" -Destination $LocalPath -Recurse -Force
    # Copy manifest explicitly (dotfile may be missed by wildcard)
    Copy-Item -Path $manifestPath -Destination $LocalPath -Force
}

Remove-Item $tempDir -Recurse -Force -ErrorAction SilentlyContinue
$script:cleanRoomTempDir = $null

Write-Host ''
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ' CLEAN-ROOM COPY COMPLETE' -ForegroundColor Cyan
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host "  Path     : $LocalPath" -ForegroundColor Yellow
Write-Host "  Files    : $($allFiles.Count)" -ForegroundColor Yellow
Write-Host "  Hash     : $contentHash" -ForegroundColor Yellow
$piiScanLabel = if ($piiScanPassed) { 'Passed' } else { 'Skipped' }
Write-Host "  PII Scan : $piiScanLabel" -ForegroundColor Yellow
Write-Host ''
Write-Host '  Review the content, then either:' -ForegroundColor White
Write-Host "    1. Manually push from $LocalPath" -ForegroundColor White
Write-Host '    2. Run Publish-ToMirror.ps1 -SourcePath <path> -RemoteUrl <url>' -ForegroundColor White
Write-Host '============================================================' -ForegroundColor Cyan
Write-Host ''

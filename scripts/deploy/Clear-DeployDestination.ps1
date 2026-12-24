<#
.SYNOPSIS
    Remove what a previous deploy-local.ps1 run wrote, and nothing else.

.DESCRIPTION
    Dot-source this file, then call Clear-DeployDestination. It is what
    `deploy-local.ps1 -Overwrite` runs before copying a fresh build.

    It deletes only the items deploy-local.ps1 itself creates (#867, SR-10):
      dist/, schemas/, scripts/, docs/panels/, docs/screenshots/,
      package.json, package-lock.json, LICENSE, start.ps1, start.cmd,
      deployment-manifest.json

    Everything else in the destination is kept, including server state that
    an install may hold there: data/ (the SQLite catalog index.db with its
    -wal/-shm files, embeddings, state, messaging, models), .env, logs/,
    metrics/, feedback/, snapshots/, state/, index-messaging/, instructions/,
    backups/, .certs/, node_modules/ and any file the operator added.

    The previous implementation deleted every top-level item except
    instructions/, backups/, .certs/ and node_modules/, which took the SQLite
    catalog with it.

.OUTPUTS
    [pscustomobject] with Removed and Kept (relative names).
#>

$script:DeployOwnedItems = @(
    'dist',
    'schemas',
    'scripts',
    'docs/panels',
    'docs/screenshots',
    'package.json',
    'package-lock.json',
    'LICENSE',
    'start.ps1',
    'start.cmd',
    'deployment-manifest.json'
)

function Clear-DeployDestination {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory)][string]$Destination
    )

    $removed = [System.Collections.Generic.List[string]]::new()
    $failed = [System.Collections.Generic.List[string]]::new()
    if (-not (Test-Path -LiteralPath $Destination)) {
        return [pscustomobject]@{ Removed = @(); Kept = @(); Failed = @() }
    }

    foreach ($rel in $script:DeployOwnedItems) {
        $target = Join-Path $Destination $rel
        if (-not (Test-Path -LiteralPath $target)) { continue }
        try {
            Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction Stop
            $removed.Add($rel)
        } catch {
            # A running server can hold files under dist/ open on Windows. The
            # copy step that follows overwrites them in place, so keep going.
            $failed.Add("${rel}: $($_.Exception.Message)")
        }
    }

    # docs/ is removed only when the deploy-owned subfolders were all it held.
    $docs = Join-Path $Destination 'docs'
    if ((Test-Path -LiteralPath $docs) -and -not (Get-ChildItem -LiteralPath $docs -Force | Select-Object -First 1)) {
        Remove-Item -LiteralPath $docs -Force
    }

    $kept = @(Get-ChildItem -LiteralPath $Destination -Force | ForEach-Object { $_.Name })
    return [pscustomobject]@{ Removed = $removed.ToArray(); Kept = $kept; Failed = $failed.ToArray() }
}

<#
.SYNOPSIS
    Template-compatible hook entry point for repo-local dotenv/env leak scanning.
#>
# No [CmdletBinding()]/[Parameter()] (#826): an advanced script binds a file
# named like a common parameter (`-Verbose`, `-Debug`) as a switch and drops it
# from the scan. Plain $args passes every filename through as a string.

$ErrorActionPreference = 'Stop'

$repoRoot = Split-Path -Parent $PSScriptRoot
$scanner = Join-Path $repoRoot 'scripts/hooks/pre-commit.ps1'

& $scanner @args
exit $LASTEXITCODE

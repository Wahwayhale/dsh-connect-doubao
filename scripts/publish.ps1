<#
.SYNOPSIS
    Run the local release checks. Never stages, commits, changes branches or publishes to npm.
.DESCRIPTION
    The default (-OnlyLocal) rebuilds lib/ and verifies the working tree offline.
    Prepare dependencies and the legacy host cache first; see RELEASE-CHECKLIST.md.
    -Push is opt-in and only pushes an already committed, clean topic branch to the
    project origin after the checks pass. Fork contributors should push manually.
#>
[CmdletBinding(DefaultParameterSetName='Local', SupportsShouldProcess=$true, ConfirmImpact='High')]
param(
    [Parameter(ParameterSetName='Local')][switch]$OnlyLocal,
    [Parameter(ParameterSetName='Push', Mandatory=$true)][switch]$Push
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$RepoRoot = Split-Path -Parent $PSScriptRoot

function Read-Git([string[]]$GitArgs) {
    $result = & git -C $RepoRoot @GitArgs
    if ($LASTEXITCODE -ne 0) { throw "git $($GitArgs[0]) failed (exit $LASTEXITCODE)." }
    return $result
}

function Get-PushTarget {
    $ref = Read-Git @('symbolic-ref', '--quiet', 'HEAD')
    if ($ref -notlike 'refs/heads/*' -or $ref -in @('refs/heads/main', 'refs/heads/master')) { throw 'Push a topic branch for PR review, not main/master.' }
    if (Read-Git @('status', '--porcelain', '--untracked-files=all')) {
        throw 'Commit the intended files yourself and start from a clean working tree.'
    }
    $urls = @(Read-Git @('remote', 'get-url', '--push', '--all', 'origin'))
    if ($urls.Count -ne 1 -or $urls[0] -notin @(
        'https://github.com/Wahwayhale/dsh-connect-doubao.git',
        'git@github.com:Wahwayhale/dsh-connect-doubao.git'
    )) { throw 'Expected a single push URL for Wahwayhale/dsh-connect-doubao. Check origin.' }
    $commit = Read-Git @('rev-parse', '--verify', 'HEAD')
    return "${commit}:$ref"
}

if (-not (Test-Path -LiteralPath (Join-Path $RepoRoot '.git')) -or
    (Read-Git @('rev-parse', '--show-toplevel')).Replace('/', '\') -ne $RepoRoot.Replace('/', '\')) {
    throw 'Run this script from a checkout of dsh-connect-doubao.'
}
$checkArgs = @('--offline', 'run', 'check:release')
if ($Push) {
    $target = Get-PushTarget
    $checkArgs += @('--', '--strict-git')
}
if ($WhatIfPreference) {
    Write-Host "Would rebuild lib/ and run npm $checkArgs in $RepoRoot."
    if ($Push) { Write-Host "Would request confirmation to push $target to origin." }
    return
}

Push-Location -LiteralPath $RepoRoot
try {
    & npm.cmd @checkArgs
    if ($LASTEXITCODE -ne 0) { throw "Release checks failed (exit $LASTEXITCODE)." }
} finally {
    Pop-Location
}

if ($Push -and $PSCmdlet.ShouldProcess("origin $target", 'Push verified topic branch')) {
    if ((Get-PushTarget) -cne $target) { throw 'Branch or HEAD changed during verification.' }
    & git -C $RepoRoot push --no-follow-tags origin $target
    if ($LASTEXITCODE -ne 0) { throw "git push failed (exit $LASTEXITCODE)." }
}

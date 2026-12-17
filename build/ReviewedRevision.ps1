# Read one explicitly selected, independently reviewed profile from this source tree.
function Get-ReviewedRevision([string]$Revision) {
    if ($Revision -cnotmatch '^[0-9a-f]{40}$') { throw 'Expected a full lowercase Git commit ID' }
    $folder=Join-Path $PSScriptRoot 'revisions'
    $profile=Get-Content -LiteralPath (Join-Path $folder "$Revision.json") -Raw | ConvertFrom-Json -AsHashtable
    if ($profile.schema -ne 1 -or $profile.revision -cne $Revision) {throw 'Revision profile mismatch'}
    $manifest=Join-Path $folder "$Revision.source.sha256"
    if ((Get-FileHash -LiteralPath $manifest).Hash -ne $profile.sourceSha256) {throw 'Untrusted source inventory'}
    $paths=[Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($line in Get-Content -LiteralPath $manifest) {
        if ($line -cnotmatch '^([a-f0-9]{64})  ([A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*)$' -or !$paths.Add($Matches[2])) {
            throw 'Invalid or duplicate reviewed source path'
        }
    }
    if (!$paths.Count -or ($profile.projects.Keys|Sort-Object) -join ',' -cne 'desktop,service') {throw 'Invalid project set'}
    foreach($target in 'desktop','service') {
        $project=$profile.projects[$target]
        if (!$paths.Contains($project.file) -or $project.file -notmatch '\.csproj$' -or $project.assembly -notmatch '^[A-Za-z0-9.]+$') {throw 'Invalid reviewed project'}
    }
    foreach($code in $profile.productCode,$profile.upgradeCode){
        if($code -cnotmatch '^\{[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}\}$' -or [guid]::Parse($code) -eq [guid]::Empty){throw 'Invalid reviewed product or upgrade code'}
    }
    if($profile.productCode -ceq $profile.upgradeCode){throw 'Product and upgrade codes must differ'}
    $profile.sourcePaths=@($paths)
    return $profile
}

# Packaging needs independently reviewed output manifests. Source publishing precedes that review.
function Get-ReviewedPayloadRevision([string]$Revision) {
    $profile=Get-ReviewedRevision $Revision
    foreach($target in 'service','desktop') {
        $project=$profile.projects[$target]
        if (!$project.Contains('sha256') -or $project.sha256 -cnotmatch '^[a-f0-9]{64}$' -or
            !$project.Contains('count') -or $project.count -lt 1) {throw "Missing reviewed payload inventory for $target"}
    }
    return $profile
}
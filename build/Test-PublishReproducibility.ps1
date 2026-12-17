#requires -Version 7.2
# Compare two already completed, independently rooted publishes. No build or product execution.
param([Parameter(Mandatory)][string]$First,[Parameter(Mandatory)][string]$Second,[Parameter(Mandatory)][string]$Revision)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'ReviewedRevision.ps1')
$profile=Get-ReviewedPayloadRevision $Revision
$roots=@((Resolve-Path $First).Path,(Resolve-Path $Second).Path)
if($roots[0] -eq $roots[1]){throw 'Use two distinct clean build roots'}
function Digest($file){(Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()}
function DebugRecords($file) {
    $stream=[IO.File]::OpenRead($file)
    $reader=[Reflection.PortableExecutable.PEReader]::new($stream)
    try {
        foreach($entry in $reader.ReadDebugDirectory()) {
            $type=$entry.Type.ToString()
            if($type -eq 'PdbChecksum') {
                $data=$reader.ReadPdbChecksumDebugDirectoryData($entry)
                "$type $($data.AlgorithmName) $([Convert]::ToHexString([byte[]]$data.Checksum))"
            } elseif($type -eq 'CodeView'){
                $data=$reader.ReadCodeViewDebugDirectoryData($entry)
                "$type $($data.Guid) $($data.Age)"
            } else {$type}
        }
    } finally {$reader.Dispose();$stream.Dispose()}
}
$result=@{}
foreach($target in 'desktop','service'){
    $project=$profile.projects[$target]
    $manifest=Join-Path $roots[0] "$target.sha256"
    foreach($root in $roots){
        if((Digest (Join-Path $root "$target.sha256")) -ne $project.sha256){throw "Unapproved manifest at $target"}
        $files=@(Get-ChildItem (Join-Path $root "payload/$target") -File -Force -Recurse)
        if($files.Count -ne $project.count -or $files.Extension -contains '.pdb'){throw "Unexpected $target file set"}
        foreach($line in Get-Content $manifest){
            if($line -notmatch '^([a-f0-9]{64})  (.+)$'){throw 'Malformed reviewed manifest'}
            $expected=$Matches[1];$name=$Matches[2]
            if((Digest (Join-Path $root "payload/$target/$name")) -ne $expected){throw "Changed $target/$name"}
        }
    }
    $sourceRel=Split-Path $project.file -Parent
    $objRel="source/$sourceRel/obj/Release/net10.0-windows/win-x64"
    $objA=Join-Path $roots[0] $objRel
    $objB=Join-Path $roots[1] $objRel
    $projectName=[IO.Path]::GetFileNameWithoutExtension($project.file)
    $objectNames=@("$projectName.AssemblyInfo.cs")
    if($target -eq 'desktop'){ $objectNames+=@('Theme.baml',"$($project.assembly).g.resources","$($project.assembly)_Content.g.cs") }
    $objectHashes=@{}
    foreach($name in $objectNames){
        $hash=Digest (Join-Path $objA $name)
        if($hash -ne (Digest (Join-Path $objB $name))){throw "Generated input differs: $target/$name"}
        $objectHashes[$name]=$hash
    }
    if(!(Select-String -LiteralPath (Join-Path $objA "$projectName.AssemblyInfo.cs") -SimpleMatch $Revision)){throw 'Reviewed source revision missing from assembly information'}
    $debug=@{}
    foreach($extension in 'dll','exe'){
        $name="$($project.assembly).$extension"
        $a=@(DebugRecords (Join-Path $roots[0] "payload/$target/$name"))
        $b=@(DebugRecords (Join-Path $roots[1] "payload/$target/$name"))
        if(($a -join '|') -cne ($b -join '|')){throw "PE debug records differ: $name"}
        $debug[$name]=$a
    }
    $result[$target]=[ordered]@{files=$project.count;manifest=$project.sha256;generated=$objectHashes;debugRecords=$debug;publishedPdbs=0}
}
$result|ConvertTo-Json -Depth 5

#requires -Version 7.2
# Exercise an independently retained repair source without running Windows Installer actions.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Package,[Parameter(Mandatory)][string]$Revision,
    [Parameter(Mandatory)][string]$ReviewedPackage,
    [Parameter(Mandatory)][string]$RecoveryDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'ReviewedRevision.ps1')
. (Join-Path $PSScriptRoot 'PayloadPaths.ps1')
$profile=Get-ReviewedPayloadRevision $Revision
$approved=Get-Content -LiteralPath $ReviewedPackage -Raw | ConvertFrom-Json -AsHashtable
if ($approved.schema -ne 1 -or $approved.revision -cne $Revision -or $approved.sha256 -cnotmatch '^[a-f0-9]{64}$' -or
    $approved.packageCode -cnotmatch '^\{[A-F0-9]{8}(?:-[A-F0-9]{4}){3}-[A-F0-9]{12}\}$' -or [guid]::Parse($approved.packageCode) -eq [guid]::Empty -or
    $approved.packageCode -cin @($profile.productCode,$profile.upgradeCode)) {throw 'Invalid reviewed package receipt'}
$ExpectedSha256=$approved.sha256
Add-Type -Path (Join-Path $PSScriptRoot 'MsiDatabase.cs')
$root=[IO.Path]::GetFullPath($RecoveryDirectory)
Assert-LocalTreePath ([IO.Path]::GetDirectoryName($root))
if(Test-Path -LiteralPath $root){throw 'Recovery directory must be new'}
$null=[IO.Directory]::CreateDirectory($root)
$copy=Join-Path $root 'repair-source.msi'
$packageFile=(Resolve-Path -LiteralPath $Package).Path
Assert-LocalTreePath $packageFile
[TwinPackaging.Database]::StageFile([IO.Path]::GetDirectoryName($packageFile),[IO.Path]::GetFileName($packageFile),$copy)
if((Get-FileHash -LiteralPath $copy).Hash -ne $ExpectedSha256){throw 'Retained MSI hash mismatch'}
$db=[TwinPackaging.Database]::new($copy,$false)
function Require([bool]$ok,[string]$message){if(!$ok){throw $message}}
try {
    $tables=@($db.Rows('SELECT `Name` FROM `_Tables`')|ForEach-Object {$_[0]})
    function ExactSet([string[]]$actual,[string[]]$expected,[string]$label) {
        Require ($actual.Count -eq $expected.Count) "Wrong $label count"
        foreach($item in $expected){Require ($actual -ccontains $item) "Wrong $label membership"}
    }
    ExactSet $tables @('Property','Directory','Component','File','Feature','FeatureComponents','Media','InstallExecuteSequence') 'table'
    $streams=@($db.Rows('SELECT `Name` FROM `_Streams`')|ForEach-Object {$_[0]})
    ExactSet $streams @('service.cab','desktop.cab','service.sha256','desktop.sha256',([char]5+'SummaryInformation')) 'stream'
    Require ($db.Rows('SELECT `Name` FROM `_Storages`').Count -eq 0) 'Unexpected nested storage'
    $summary=$db.ReadSummary()
    $expectedSummary=@{2='text/Installation Database';3='text/Sentionce Twin Engineering';4='text/Sentionce';
        7='text/x64;1033';9="text/$($approved.packageCode)";14='int/500';15='int/2';19='int/2'}
    Require ($summary.Count -eq $expectedSummary.Count) 'Wrong summary property count'
    foreach($key in $expectedSummary.Keys){Require ($summary[[int]$key] -ceq $expectedSummary[$key]) "Wrong summary property $key"}
    $properties=@{ProductName='Sentionce Twin Engineering';ProductVersion=$profile.productVersion;ProductLanguage='1033';
        ProductCode=$profile.productCode;UpgradeCode=$profile.upgradeCode;Manufacturer='Sentionce';ALLUSERS='1';INSTALLLEVEL='1'}
    $props=$db.Rows('SELECT `Property`,`Value` FROM `Property`')
    Require ($props.Count -eq $properties.Count) 'Wrong product property count'
    foreach($p in $props){Require ($properties.Keys -ccontains $p[0] -and $properties[$p[0]] -ceq $p[1]) "Wrong product property $($p[0])"}
    $actions=$db.Rows('SELECT `Action`,`Condition`,`Sequence` FROM `InstallExecuteSequence` ORDER BY `Sequence`')
    $sequence=[ordered]@{CostInitialize=800;FileCost=900;CostFinalize=1000;InstallValidate=1400;InstallInitialize=1500;
        ProcessComponents=1600;UnpublishFeatures=1800;RemoveFiles=3500;InstallFiles=4000;RegisterUser=6000;
        RegisterProduct=6100;PublishFeatures=6300;PublishProduct=6400;InstallFinalize=6600}
    Require ($actions.Count -eq $sequence.Count) 'Wrong action count'
    $ordinal=0
    foreach($action in $sequence.Keys){
        $r=$actions[$ordinal++]
        Require ($r[0] -ceq $action -and $r[1] -ceq '' -and $r[2] -ceq [string]$sequence[$action]) "Wrong action tuple for $action"
    }
    $dirs=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    foreach($r in $db.Rows('SELECT `Directory`,`Directory_Parent`,`DefaultDir` FROM `Directory`')){$dirs[$r[0]]=$r}
    Require ($dirs['TARGETDIR'][1] -ceq '' -and $dirs['TARGETDIR'][2] -ceq 'SourceDir' -and $dirs['ProgramFiles64Folder'][1] -ceq 'TARGETDIR' -and $dirs['ProgramFiles64Folder'][2] -ceq '.') 'Invalid installer root directories'
    $verifiedDirs=3
    Require ($dirs['INSTALLDIR'][1] -ceq 'ProgramFiles64Folder' -and $dirs['INSTALLDIR'][2] -ceq 'TWINENG|Sentionce Twin Engineering') 'Wrong install root'
    $components=@{}; $guids=@{}
    foreach($r in $db.Rows('SELECT `Component`,`ComponentId`,`Directory_`,`Attributes`,`KeyPath` FROM `Component`')){
        Require ($r[3] -eq '256' -and !$guids.ContainsKey($r[1]) -and [guid]::Parse($r[1]) -ne [guid]::Empty) 'Invalid x64 component identity'
        $components[$r[0]]=$r; $guids[$r[1]]=$true
    }
    $features=@{}
    foreach($r in $db.Rows('SELECT `Feature_`,`Component_` FROM `FeatureComponents`')){
        Require ($r[0] -ceq 'Twin' -and $components.ContainsKey($r[1])) 'Invalid feature link'
        $features[$r[1]]=$true
    }
    $files=$db.Rows('SELECT `File`,`Component_`,`FileName`,`FileSize`,`Attributes`,`Sequence` FROM `File` ORDER BY `Sequence`')
    $total=$profile.projects.service.count+$profile.projects.desktop.count
    Require ($files.Count -eq $total -and $features.Count -eq $total -and $components.Count -eq $total) 'Wrong component or file inventory'
    $media=$db.Rows('SELECT `DiskId`,`LastSequence`,`Cabinet` FROM `Media` ORDER BY `DiskId`')
    Require ($media.Count -eq 2) 'Wrong media count'
    $index=0
    foreach($target in 'service','desktop'){
        $disk=if($target -eq 'service'){0}else{1}
        $cab="$target.cab"
        $list=Join-Path $root "$target.sha256"; $cabPath=Join-Path $root $cab
        $last=if($disk -eq 0){$profile.projects.service.count}else{$total}
        Require ($media[$disk][0] -eq [string]($disk+1) -and $media[$disk][1] -eq [string]$last -and $media[$disk][2] -ceq "#$cab") 'Wrong cabinet boundary or external source'
        $db.Extract("$target.sha256",$list); $db.Extract($cab,$cabPath)
        Require ((Get-FileHash -LiteralPath $list).Hash -eq $profile.projects[$target].sha256) 'Embedded hash manifest differs from frozen release input'
        $layout=Get-PayloadLayout $list $target $index
        Require ($layout.entries.Count -eq $last-$index) 'Unexpected manifest count'
        foreach($dir in $layout.directories.Values) {
            Require ($dirs.ContainsKey($dir.id)) 'Missing installer payload directory'
            $d=$dirs[$dir.id]
            Require ($d[1] -ceq $dir.parent -and $d[2] -ceq $dir.name) 'Unexpected installer directory or short alias'
            $verifiedDirs++
        }
        $folder=Join-Path $root $target
        $null=[IO.Directory]::CreateDirectory($folder)
        # Keep the cabinet read-locked from preflight through expansion. All
        # members must be the exact flat identifiers derived from reviewed paths.
        $reader=[IO.BinaryReader]::new([IO.File]::OpenRead($cabPath))
        try {
            Require ($reader.ReadUInt32() -eq 0x4643534d) 'Invalid cabinet'
            $reader.BaseStream.Position=8
            Require ($reader.ReadUInt32() -eq $reader.BaseStream.Length) 'Unexpected cabinet length'
            $reader.BaseStream.Position=16; $offset=$reader.ReadUInt32()
            $reader.BaseStream.Position=26; $folders=$reader.ReadUInt16(); $count=$reader.ReadUInt16()
            Require ($folders -gt 0 -and $reader.ReadUInt16() -eq 0 -and $count -eq $layout.entries.Count) 'Unsupported cabinet header'
            Require ($offset -ge (36+8*$folders) -and ([long]$offset+50*$count) -le $reader.BaseStream.Length) 'Invalid cabinet file table bounds'
            $reader.BaseStream.Position=$offset
            foreach($entry in $layout.entries){
                $size=$reader.ReadUInt32(); $reader.BaseStream.Position+=4
                $folderIndex=$reader.ReadUInt16()
                Require ($folderIndex -lt $folders -and $folderIndex -lt 0xfffd) 'Unexpected cabinet folder'
                $reader.BaseStream.Position+=6
                $nameBytes=$reader.ReadBytes(34)
                Require ($nameBytes.Length -eq 34 -and $nameBytes[33] -eq 0 -and [Text.Encoding]::ASCII.GetString($nameBytes,0,33) -ceq $entry.id) 'Unapproved cabinet member name'
                $r=$files[$index];$index++
                Require ($r[0] -ceq $entry.id -and $r[1] -ceq $entry.component -and $r[2] -ceq $entry.name -and [int]$r[3] -eq $size -and $r[4] -eq '16384' -and [int]$r[5] -eq $entry.seq) 'Unexpected MSI file, sequence or short alias'
                $c=$components[$entry.component]
                Require ($c[4] -ceq $entry.id -and $c[2] -ceq $entry.parent -and $features.ContainsKey($entry.component)) 'File is not in its reviewed component directory'
            }
            Assert-LocalTreePath $folder
            & "$env:SystemRoot/System32/expand.exe" '-F:*' $cabPath $folder | Out-Null
            if($LASTEXITCODE){throw 'Independent cabinet expansion failed'}
            Require (@([IO.Directory]::EnumerateFileSystemEntries($folder)).Count -eq $count) 'Cabinet expansion count mismatch'
            foreach($entry in $layout.entries){
                $actual=Join-Path $folder $entry.id
                $item=Get-Item -LiteralPath $actual -Force
                Require (!$item.PSIsContainer -and !$item.LinkType -and !($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -and $item.Name -ceq $entry.id) 'Unexpected expanded member identity'
                Require ((Get-FileHash -LiteralPath $actual).Hash -eq $entry.hash) "Recovered file mismatch $($entry.relative)"
            }
        } finally {$reader.Dispose()}
    }
    Require ($verifiedDirs -eq $dirs.Count) 'Unreviewed MSI directory'
    [pscustomobject]@{filesRecovered=$index;components=$components.Count;cabinets=$media.Count;packageSha256=$ExpectedSha256.ToLowerInvariant();mode='read-only MSI inspection and independent repair-source extraction'}|ConvertTo-Json
} finally {$db.Dispose()}
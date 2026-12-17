#requires -Version 7.2
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Revision,[Parameter(Mandatory)][string]$Published,[Parameter(Mandatory)][string]$Destination)
$ErrorActionPreference='Stop'
Set-StrictMode -Version Latest
. (Join-Path $PSScriptRoot 'ReviewedRevision.ps1')
. (Join-Path $PSScriptRoot 'PayloadPaths.ps1')
$profile=Get-ReviewedPayloadRevision $Revision
$src=(Resolve-Path -LiteralPath $Published).Path
$out=[IO.Path]::GetFullPath($Destination)
if(Test-Path -LiteralPath $out){throw 'Expected a new output directory'}
Assert-LocalTreePath $src
Assert-LocalTreePath ([IO.Path]::GetDirectoryName($out))
$null=[IO.Directory]::CreateDirectory($out)
$null=[IO.Directory]::CreateDirectory((Join-Path $out 'cab-input'))
Add-Type -Path (Join-Path $PSScriptRoot 'MsiDatabase.cs')
$msi=Join-Path $out 'Sentionce-Twin-Engineering.msi'

function GuidText([string]$hex){([guid]::ParseExact($hex,'N')).ToString('B').ToUpperInvariant()}
function NewCode {([guid]::NewGuid()).ToString('B').ToUpperInvariant()}
$packageCode=NewCode
$db=[TwinPackaging.Database]::new($msi,$true)
function Sql([string]$sql){$db.Execute($sql,@())}
function Insert([string]$table,[string[]]$cols,[object[]]$values){
    $quoted=($cols|ForEach-Object {'`'+$_+'`'}) -join ','
    $marks=(('?,')*$cols.Length).TrimEnd(',')
    $db.Execute(('INSERT INTO `{0}` ({1}) VALUES ({2})' -f $table,$quoted,$marks),$values)
}
try {
    Sql 'CREATE TABLE `Property` (`Property` CHAR(72) NOT NULL, `Value` CHAR(0) NOT NULL LOCALIZABLE PRIMARY KEY `Property`)'
    Sql 'CREATE TABLE `Directory` (`Directory` CHAR(72) NOT NULL, `Directory_Parent` CHAR(72), `DefaultDir` CHAR(255) NOT NULL LOCALIZABLE PRIMARY KEY `Directory`)'
    Sql 'CREATE TABLE `Component` (`Component` CHAR(72) NOT NULL, `ComponentId` CHAR(38), `Directory_` CHAR(72) NOT NULL, `Attributes` SHORT NOT NULL, `Condition` CHAR(255), `KeyPath` CHAR(72) PRIMARY KEY `Component`)'
    Sql 'CREATE TABLE `File` (`File` CHAR(72) NOT NULL, `Component_` CHAR(72) NOT NULL, `FileName` CHAR(255) NOT NULL LOCALIZABLE, `FileSize` LONG NOT NULL, `Version` CHAR(72), `Language` CHAR(20), `Attributes` SHORT, `Sequence` SHORT NOT NULL PRIMARY KEY `File`)'
    Sql 'CREATE TABLE `Feature` (`Feature` CHAR(38) NOT NULL, `Feature_Parent` CHAR(38), `Title` CHAR(64) LOCALIZABLE, `Description` CHAR(255) LOCALIZABLE, `Display` SHORT, `Level` SHORT NOT NULL, `Directory_` CHAR(72), `Attributes` SHORT NOT NULL PRIMARY KEY `Feature`)'
    Sql 'CREATE TABLE `FeatureComponents` (`Feature_` CHAR(38) NOT NULL, `Component_` CHAR(72) NOT NULL PRIMARY KEY `Feature_`,`Component_`)'
    Sql 'CREATE TABLE `Media` (`DiskId` SHORT NOT NULL, `LastSequence` SHORT NOT NULL, `DiskPrompt` CHAR(64) LOCALIZABLE, `Cabinet` CHAR(255), `VolumeLabel` CHAR(32), `Source` CHAR(72) PRIMARY KEY `DiskId`)'
    Sql 'CREATE TABLE `InstallExecuteSequence` (`Action` CHAR(72) NOT NULL, `Condition` CHAR(255), `Sequence` SHORT PRIMARY KEY `Action`)'
    $properties=@{ProductName='Sentionce Twin Engineering';ProductVersion=$profile.productVersion;ProductLanguage='1033';
        ProductCode=$profile.productCode;UpgradeCode=$profile.upgradeCode;Manufacturer='Sentionce';ALLUSERS='1';INSTALLLEVEL='1'}
    foreach($pair in $properties.GetEnumerator()){ Insert Property Property,Value @($pair.Key,$pair.Value) }
    Insert Directory Directory,Directory_Parent,DefaultDir @('TARGETDIR',$null,'SourceDir')
    Insert Directory Directory,Directory_Parent,DefaultDir @('ProgramFiles64Folder','TARGETDIR','.')
    Insert Directory Directory,Directory_Parent,DefaultDir @('INSTALLDIR','ProgramFiles64Folder','TWINENG|Sentionce Twin Engineering')
    Insert Feature Feature,Title,Level,Directory_,Attributes @('Twin','Sentionce Twin Engineering',1,'INSTALLDIR',0)
    # Each target's manifest defines its entire installation subtree.
    $actions=[ordered]@{CostInitialize=800;FileCost=900;CostFinalize=1000;InstallValidate=1400;InstallInitialize=1500;
        ProcessComponents=1600;UnpublishFeatures=1800;RemoveFiles=3500;InstallFiles=4000;RegisterUser=6000;
        RegisterProduct=6100;PublishFeatures=6300;PublishProduct=6400;InstallFinalize=6600}
    foreach($pair in $actions.GetEnumerator()){ Insert InstallExecuteSequence Action,Sequence @($pair.Key,$pair.Value) }
    $sequence=0
    $disk=0
    foreach($target in 'service','desktop'){
        $list=Join-Path $out "$target.sha256"
        [TwinPackaging.Database]::StageFile($src,"$target.sha256",$list)
        if((Get-FileHash -LiteralPath $list).Hash -ne $profile.projects[$target].sha256){throw "Unexpected $target manifest"}
        $root=Join-Path $src "payload/$target"
        $layout=Get-PayloadLayout $list $target $sequence
        if($layout.entries.Count -ne $profile.projects[$target].count){throw 'Manifest count mismatch'}
        Assert-StagedInventory $root $layout
        foreach($dir in $layout.directories.Values){Insert Directory Directory,Directory_Parent,DefaultDir @($dir.id,$dir.parent,$dir.name)}
        $cab="$target.cab"
        $ddf=[Collections.Generic.List[string]]::new()
        foreach($line in @('.OPTION EXPLICIT','.Set Cabinet=ON','.Set Compress=ON','.Set CompressionType=MSZIP',
            ".Set CabinetNameTemplate=$cab",'.Set DiskDirectory1=.','.Set MaxDiskSize=0','.Set MaxCabinetSize=0',
            ".Set RptFileName=$target.rpt",".Set InfFileName=$target.inf")){$ddf.Add($line)}
        foreach($entry in $layout.entries){
            $sequence=$entry.seq
            $file=$entry.id
            $path=Join-Path $out "cab-input/$file"
            [TwinPackaging.Database]::StageFile($root,$entry.relative,$path)
            if((Get-FileHash -LiteralPath $path).Hash -ne $entry.hash){throw "File hash mismatch $target/$($entry.relative)"}
            $meta=[TwinPackaging.Database]::VersionOf($path)
            Insert Component Component,ComponentId,Directory_,Attributes,KeyPath @($entry.component,(GuidText ($file.Substring(1))),$entry.parent,256,$file)
            Insert FeatureComponents Feature_,Component_ @('Twin',$entry.component)
            Insert File File,Component_,FileName,FileSize,Version,Language,Attributes,Sequence @($file,$entry.component,$entry.name,[int](Get-Item -LiteralPath $path).Length,$meta[0],$meta[1],16384,$sequence)
            $ddf.Add(('cab-input\{0} {0}' -f $file))
        }
        $ddfPath=Join-Path $out "$target.ddf"
        [IO.File]::WriteAllLines($ddfPath,$ddf,[Text.Encoding]::ASCII)
        Push-Location -LiteralPath $out
        try {
            & "$env:SystemRoot/System32/makecab.exe" /V0 /F $ddfPath
            if($LASTEXITCODE){throw "makecab failed $LASTEXITCODE"}
        } finally {Pop-Location}
        $disk++
        Insert Media DiskId,LastSequence,Cabinet @($disk,$sequence,"#$cab")
        Insert _Streams Name,Data @($cab,[IO.FileInfo]::new((Join-Path $out $cab)))
        Insert _Streams Name,Data @("$target.sha256",[IO.FileInfo]::new($list))
    }
    $db.Summary($packageCode)
    $db.Commit()
} finally {$db.Dispose()}
$digest=(Get-FileHash -LiteralPath $msi).Hash.ToLowerInvariant()
[ordered]@{schema=1;revision=$Revision;sha256=$digest;packageCode=$packageCode} | ConvertTo-Json |
    Set-Content -LiteralPath (Join-Path $out 'proposed-package.json') -Encoding utf8NoBOM
Get-FileHash -LiteralPath $msi

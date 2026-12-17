#requires -Version 7.2
# Only disposable cloned MSI databases are edited. No Windows Installer action is executed.
param([Parameter(Mandatory)][string]$Package,[Parameter(Mandatory)][string]$Revision,
      [Parameter(Mandatory)][string]$ReviewedPackage,[Parameter(Mandatory)][string]$WorkDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
Add-Type -Path (Join-Path $PSScriptRoot 'MsiDatabase.cs')
$approved=Get-Content -LiteralPath $ReviewedPackage -Raw|ConvertFrom-Json
if ((Get-FileHash -LiteralPath $Package).Hash -ne $approved.sha256){throw 'Input fixture differs from reviewed reference'}
$root=[IO.Path]::GetFullPath($WorkDirectory)
if(Test-Path -LiteralPath $root){throw 'Use a new fixture directory'}
$null=[IO.Directory]::CreateDirectory($root)
$seed=(Resolve-Path -LiteralPath $Package).Path
$editCases=@(
    @('extra-table','Wrong table count','CREATE TABLE `ExtraFixture` (`Id` CHAR(16) NOT NULL PRIMARY KEY `Id`)'),
    @('file-short-alias','Unexpected MSI file, sequence or short alias',"UPDATE ``File`` SET ``FileName``='ALIAS.BIN|fixture.bin' WHERE ``Sequence``=1"),
    @('directory-alias','Unexpected installer directory or short alias',"UPDATE ``Directory`` SET ``DefaultDir``='ALIAS|fixture' WHERE ``Directory_Parent``='INSTALLDIR'"),
    @('cab-member','Unapproved cabinet member name','cab-member'),
    @('extra-stream','Wrong stream count','stream'),
    @('template','Wrong summary property 7','summary:7'),
    @('package-code','Wrong summary property 9','summary:9'),
    @('product-code','Wrong product property ProductCode',"UPDATE ``Property`` SET ``Value``='{11111111-1111-4111-8111-111111111111}' WHERE ``Property``='ProductCode'"),
    @('product-version','Wrong product property ProductVersion',"UPDATE ``Property`` SET ``Value``='1.0.1' WHERE ``Property``='ProductVersion'"),
    @('action-condition','Wrong action tuple for InstallFiles',"UPDATE ``InstallExecuteSequence`` SET ``Condition``='0' WHERE ``Action``='InstallFiles'"),
    @('action-number','Wrong action tuple for InstallFiles',"UPDATE ``InstallExecuteSequence`` SET ``Sequence``=4010 WHERE ``Action``='InstallFiles'")
)
$installer=New-Object -ComObject WindowsInstaller.Installer
foreach($case in $editCases){
    $name,$reason,$change=$case
    $dir=Join-Path $root $name
    $null=[IO.Directory]::CreateDirectory($dir)
    $file=Join-Path $dir 'fixture.msi'
    [IO.File]::Copy($seed,$file)
    $db=$installer.OpenDatabase($file,1)
    try {
        if($change.StartsWith('summary:')){
            $id=[int]$change.Split(':')[1]
            $summary=$db.SummaryInformation(1)
            try {
                $value=if($id -eq 7){'Intel;1033'}else{'{11111111-1111-4111-8111-111111111111}'}
                $summary.GetType().InvokeMember('Property',[Reflection.BindingFlags]::SetProperty,$null,$summary,@($id,$value))|Out-Null
                $summary.Persist()
            } finally {[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($summary)}
        } elseif($change -eq 'cab-member'){
            # Change only the first character of one flat ID in an inert fixture.
            $part=Join-Path $dir 'fixture.cab'
            $reference=[TwinPackaging.Database]::new($seed,$false)
            try {$reference.Extract('service.cab',$part)} finally {$reference.Dispose()}
            $bytes=[IO.File]::Open($part,'Open','ReadWrite','None')
            $header=[IO.BinaryReader]::new($bytes)
            try {
                $bytes.Position=16; $filesOffset=$header.ReadUInt32()
                $bytes.Position=$filesOffset+16; $bytes.WriteByte([byte][char]'X')
            } finally {$header.Dispose()}
            $rec=$installer.CreateRecord(1)
            $rec.SetStream(1,$part)
            $view=$db.OpenView("UPDATE ``_Streams`` SET ``Data``=? WHERE ``Name``='service.cab'")
            try {$view.Execute($rec)} finally {$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view);[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($rec)}
        } elseif($change -eq 'stream'){
            $part=Join-Path $dir 'marker.txt'
            [IO.File]::WriteAllText($part,'inert fixture')
            $rec=$installer.CreateRecord(2)
            $rec.GetType().InvokeMember('StringData',[Reflection.BindingFlags]::SetProperty,$null,$rec,@(1,'extra-fixture'))|Out-Null
            $rec.SetStream(2,$part)
            $view=$db.OpenView('INSERT INTO `_Streams` (`Name`,`Data`) VALUES (?,?)')
            try {$view.Execute($rec)} finally {$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view);[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($rec)}
        } else {
            $view=$db.OpenView($change)
            try {$view.Execute()} finally {$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
            if($name -eq 'extra-table'){
                $view=$db.OpenView("INSERT INTO ``ExtraFixture`` (``Id``) VALUES ('inert')")
                try {$view.Execute()} finally {$view.Close();[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($view)}
            }
        }
        $db.Commit()
    } finally {[void][Runtime.InteropServices.Marshal]::FinalReleaseComObject($db)}
    # Synthetic fixture receipt permits the structural check to be tested past the hash gate.
    # The independent product metadata and source/payload profile never change.
    $receipt=Join-Path $dir 'fixture-receipt.json'
    $approved.sha256=(Get-FileHash -LiteralPath $file).Hash.ToLowerInvariant()
    $approved|ConvertTo-Json|Set-Content -LiteralPath $receipt
    $failure=$null
    try { & (Join-Path $PSScriptRoot 'Test-OfflineMsi.ps1') -Package $file -Revision $Revision -ReviewedPackage $receipt -RecoveryDirectory (Join-Path $dir 'recovery') }
    catch {$failure=$_.Exception.Message}
    if (!$failure -or !$failure.Contains($reason)){throw "$name unexpected result: $failure"}
    if($name -cin 'cab-member','file-short-alias','directory-alias'){
        $folder=Join-Path $dir 'recovery/service'
        if([IO.Directory]::Exists($folder) -and [IO.Directory]::GetFileSystemEntries($folder).Length){throw 'Unexpected extraction before validation'}
    }
    "$name rejected: $reason"
}

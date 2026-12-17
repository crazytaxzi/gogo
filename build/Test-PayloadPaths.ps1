#requires -Version 7.2
# Use a new directory on a local NTFS volume. Fixtures contain only synthetic data.
param([Parameter(Mandatory)][string]$WorkDirectory)
Set-StrictMode -Version Latest
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'PayloadPaths.ps1')
Add-Type -Path (Join-Path $PSScriptRoot 'MsiDatabase.cs')
$work=[IO.Path]::GetFullPath($WorkDirectory)
if(Test-Path -LiteralPath $work){throw 'Use a new work directory'}
$null=[IO.Directory]::CreateDirectory($work)
$manifest=Join-Path $work 'synthetic.sha256'
function Layout([string[]]$names){
    $lines=@($names | ForEach-Object {('a'*64)+'  '+$_})
    [Array]::Sort($lines,[StringComparer]::Ordinal)
    [IO.File]::WriteAllLines($manifest,[string[]]$lines)
    return Get-PayloadLayout $manifest 'service' 0
}
function Refuses([string]$label,[scriptblock]$action,[string]$reason) {
    try {& $action|Out-Null} catch {
        if(!$_.Exception.ToString().Contains($reason)){throw "$label failed for an unexpected reason: $_"}
        "$label rejected";return
    }
    throw "$label was accepted"
}
foreach($invalid in @('../item','a/../item','a/./item','a//item','/rooted','C:/item','\\host\item','a\item',
    'a*','[test]','a:file','a ','a/','a~1','./a')){
    Refuses 'noncanonical spelling' {Layout @($invalid)} 'Invalid normalized relative payload path'
}
foreach($invalid in @('CON','lpt1.txt','aux.tar.gz','app./file','file.')){
    Refuses 'Windows name alias' {Layout @($invalid)} 'Invalid Windows payload component'
}
Refuses 'case-only file' {Layout @('A.dll','a.dll')} 'Ambiguous payload name'
Refuses 'case-only directory' {Layout @('Bin/a','bin/b')} 'Ambiguous payload name'
Refuses 'duplicate entry' {Layout @('A.dll','A.dll')} 'Duplicate or unordered'
Refuses 'file and directory' {Layout @('a','a/b')} 'Ambiguous payload name'
Refuses 'generated MSI short alias' {Layout @('A.txt','F0000001.BIN')} 'Ambiguous payload name'

$staged=Join-Path $work '[literal-dir]'
$outside=Join-Path $work 'outside'
$null=[IO.Directory]::CreateDirectory($staged);$null=[IO.Directory]::CreateDirectory($outside)
[IO.File]::WriteAllText((Join-Path $staged 'Here.txt'),'fixture')
$layout=Layout @('Here.txt')
Assert-StagedInventory $staged $layout
[TwinPackaging.Database]::StageFile($staged,'Here.txt',(Join-Path $work 'literal-copy'))
Refuses 'case mismatch on disk' {Assert-StagedInventory $staged (Layout @('here.txt'))} 'case alias'
[IO.File]::WriteAllText((Join-Path $outside 'Other.txt'),'external fixture')
$hard=Join-Path $staged 'Second.txt'
$null=New-Item -ItemType HardLink -Path $hard -Target (Join-Path $outside 'Other.txt')
Refuses 'hard link to sibling' {[TwinPackaging.Database]::StageFile($staged,'Second.txt',(Join-Path $work 'denied-copy'))} 'Indirect staged file identity'
[IO.File]::Delete($hard)
$junction=Join-Path $staged 'redirect'
$null=New-Item -ItemType Junction -Path $junction -Target $outside
Refuses 'directory junction in inventory' {Assert-StagedInventory $staged $layout} 'Reparse point'
Refuses 'redirected handle' {[TwinPackaging.Database]::StageFile($staged,'redirect/Other.txt',(Join-Path $work 'denied-copy'))} 'Indirect staged file identity'
[IO.Directory]::Delete($junction)
if(Test-Path -LiteralPath (Join-Path $work 'denied-copy')){throw 'Denied copy created'}
'Validated literal directory and bound source handle.'

# Run in a real interactive standard-user session. No registration or sign-in side effects.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Executable,
    [Parameter(Mandatory=$true)][ValidatePattern('^[0-9a-f]{32}$')][string]$RunId
)
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$run=Join-Path $root "refuse\user-$RunId"
$me=[Security.Principal.WindowsIdentity]::GetCurrent()
$session=[Diagnostics.Process]::GetCurrentProcess().SessionId
$admin=[Security.Principal.WindowsPrincipal]::new($me).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if($session -lt 1 -or $admin -or $me.IsSystem -or ![Environment]::UserInteractive){
    throw 'Interactive standard user required.'
}
if(!(Test-Path -LiteralPath $run -PathType Container)){throw 'Missing disposable output directory'}
$exePath=(Get-Item -LiteralPath $Executable).FullName
if(!(Split-Path -Leaf $exePath).Equals('Sentionce.Service.exe') -or
    !$exePath.StartsWith((Join-Path $root 'refuse\'),[StringComparison]::OrdinalIgnoreCase)){
    throw 'Expected the local engineering service binary.'
}
. "$PSScriptRoot\VerificationPayload.ps1"
$payload=Get-VerificationPayload $exePath
$payload.files|ConvertTo-Json -Depth 3|Set-Content -LiteralPath (Join-Path $run 'payload.json') -Encoding UTF8
$receipt=[ordered]@{session=$session;administrator=$admin;system=$me.IsSystem;interactive=[Environment]::UserInteractive;
    payload=$payload.sha256;managed=$payload.files['Sentionce.Service.dll'];
    started=[DateTime]::UtcNow.ToString('o');binary=(Get-FileHash -LiteralPath $exePath).Hash;step='start';ok=$false}
function Save-Receipt {
    $receipt | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $run 'session.json') -Encoding UTF8
}
Save-Receipt
$settings=@('TEMP','TMP','NODE_OPTIONS','NODE_PATH')
$old=@{}
foreach($k in $settings){$old[$k]=[Environment]::GetEnvironmentVariable($k)}
Push-Location -LiteralPath $root
try {
    $env:TEMP=$env:TMP=$run
    $env:NODE_OPTIONS=$env:NODE_PATH=''
    $receipt.step='service'
    Save-Receipt
    & "$PSScriptRoot\Verify-Service.ps1" -Executable $exePath *> (Join-Path $run 'service.log')
    if(!$? -or !(Select-String -LiteralPath (Join-Path $run 'service.log') -SimpleMatch 'PASS service foreground lifecycle' -Quiet)){throw 'Foreground verification failed'}
    $receipt.step='receipt replay'
    Save-Receipt
    $runtime=Join-Path (Split-Path -Parent $exePath) 'runtime\node.exe'
    & $runtime "$PSScriptRoot\Verify-Replay.mjs" $exePath *> (Join-Path $run 'replay.log')
    if($LASTEXITCODE -ne 0){throw 'Replay check failed'}
    if((Get-VerificationPayload $exePath).sha256 -cne $payload.sha256){throw 'Test payload changed'}
    $receipt.step='complete'
    $receipt.ok=$true
} catch {
    $_.Exception.Message | Out-File -LiteralPath (Join-Path $run 'error.log')
    throw
} finally {
    foreach($k in $settings){[Environment]::SetEnvironmentVariable($k,$old[$k])}
    Pop-Location
    $receipt.finished=[DateTime]::UtcNow.ToString('o')
    Save-Receipt
}

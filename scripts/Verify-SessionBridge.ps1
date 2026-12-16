# Disposable cross-session verification. Run from Session 0 with one interactive user.
# No service installation, stored credentials, automatic triggers or persistent tasks.
[CmdletBinding()]
param([Parameter(Mandatory)][string]$Executable,[switch]$CrashRecovery)
$ErrorActionPreference='Stop'
if([Diagnostics.Process]::GetCurrentProcess().SessionId -ne 0){throw 'Session 0 required'}
$root=Split-Path $PSScriptRoot -Parent
$exe=(Get-Item -LiteralPath $Executable).FullName
if(!$exe.StartsWith("$root\refuse\",[StringComparison]::OrdinalIgnoreCase) -or
    (Split-Path -Leaf $exe) -ne 'Sentionce.Service.exe'){throw 'Expected disposable host'}
. "$PSScriptRoot\VerificationPayload.ps1"
$payload=Get-VerificationPayload $exe
Write-Output "Verified input $($payload.sha256)"
$assembly=[Reflection.Assembly]::LoadFrom([IO.Path]::ChangeExtension($exe,'.dll'))
$channel=$assembly.GetType('Sentionce.Service.SessionChannel',$true)
$minimum=[IO.Pipes.PipeAccessRights]::Read -bor [IO.Pipes.PipeAccessRights]::WriteData -bor [IO.Pipes.PipeAccessRights]::Synchronize
if($channel.GetField('AgentRights').GetRawConstantValue() -ne [int]$minimum){throw 'Unexpected agent pipe rights'}
$users=@(Get-Process explorer -IncludeUserName | Where-Object {$_.SessionId -gt 0 -and $_.UserName})
if($users.Count -ne 1){throw 'One desktop session required'}
$person=$users[0]
$sid=([Security.Principal.NTAccount]::new($person.UserName)).Translate([Security.Principal.SecurityIdentifier]).Value
$server=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$id=[guid]::NewGuid().ToString('N')
$name="TwinSession-$id"
$task="Twin-Session-Verify-$id"
$made=$false
$monitor=$null
function Start-Monitor([string]$expected){
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.FileName=$exe
    $info.Arguments="--session-monitor $name $expected"
    $info.RedirectStandardInput=$info.RedirectStandardOutput=$info.RedirectStandardError=$true
    $proc=[Diagnostics.Process]::Start($info)
    return $proc
}
function Stop-Monitor {
    if(!$monitor){return}
    try{
        $monitor.StandardInput.Close()
        if(!$monitor.WaitForExit(5000)){throw 'Monitor did not stop'}
        if($monitor.ExitCode -ne 0){throw 'Monitor failed'}
    }finally{
        if(!$monitor.HasExited){$monitor.Kill()}
        $monitor.Dispose()
        $script:monitor=$null
    }
}
function Get-Snapshot {
    if($monitor.HasExited){throw "Exited $($monitor.ExitCode) before observation"}
    $monitor.StandardInput.WriteLine('status')
    $line=$monitor.StandardOutput.ReadLineAsync()
    if(!$line.Wait(3000) -or !$line.Result){throw 'No status reply'}
    return ($line.Result|ConvertFrom-Json)
}
function Wait-State([string]$state,[int]$seconds=10){
    $timer=[Diagnostics.Stopwatch]::StartNew()
    do{
        $s=Get-Snapshot
        if($s.status -ceq $state){
            if($state -eq 'ready' -and ($s.session -ne $person.SessionId -or $s.ageMs -gt 3000)){throw 'Invalid desktop'}
            if($state -ne 'ready' -and $null -ne $s.session){throw 'Stale session'}
            Write-Output "PASS $state in $($timer.ElapsedMilliseconds) ms"
            return
        }
        Start-Sleep -Milliseconds 150
    }while($timer.Elapsed.TotalSeconds -lt $seconds)
    throw "Expected $state got $($s.status)"
}
function Test-InvalidPeers {
    # Run inside the signed-in account. Validate disconnects without claiming a ready desktop.
    $scriptFile=Join-Path $root "refuse\session-check-$id.ps1"
    $check=@'
param([string]$Name)
$progress=$PSCommandPath+'.result'
function Mark([string]$text){Add-Content -LiteralPath $progress -Value $text}
trap {Mark ('Failure '+$_.InvocationInfo.ScriptLineNumber+' '+$_.Exception.GetBaseException().GetType().Name);exit 1}
$ErrorActionPreference='Stop'
$access=[IO.Pipes.PipeAccessRights]::Read -bor [IO.Pipes.PipeAccessRights]::WriteData -bor [IO.Pipes.PipeAccessRights]::Synchronize
function Read-Pulse([IO.Pipes.NamedPipeClientStream]$pipe) {
    $buf=[byte[]]::new(16)
    $deadline=[Threading.CancellationTokenSource]::new(3500)
    try{
        $pipe.ReadExactlyAsync($buf,0,16,$deadline.Token).AsTask().GetAwaiter().GetResult()
        return ,$buf
    }finally{$deadline.Dispose()}
}
foreach($mode in 'bad-version','silent','replay'){
    $pipe=[IO.Pipes.NamedPipeClientStream]::new('.', $Name, $access,
        [IO.Pipes.PipeOptions]::Asynchronous,[Security.Principal.TokenImpersonationLevel]::Identification,
        [IO.HandleInheritability]::None)
    try{
        Mark $mode
        $pipe.Connect(3500)
        if($mode -eq 'bad-version'){$pipe.WriteByte(99)}
        if($mode -eq 'replay'){
            $pipe.WriteByte(1)
            $old=Read-Pulse $pipe
            # Report unavailable before replaying the first challenge as ready.
            $pipe.Write([byte[]]($old+0))
            $fresh=Read-Pulse $pipe
            if([Convert]::ToHexString($old) -eq [Convert]::ToHexString($fresh)){throw 'Repeated challenge'}
            $pipe.Write([byte[]]($old+1))
        }
        $closed=$false
        try{$null=Read-Pulse $pipe}
        catch{
            if($_.Exception.GetBaseException() -isnot [IO.IOException]){throw}
            $closed=$true
        }
        if(!$closed){throw "Peer survived $mode"}
        Mark ('closed '+$mode)
    }finally{$pipe.Dispose()}
}
'@
    $childTask="$task-check"
    $registered=$false
    try{
        [IO.File]::WriteAllText($scriptFile,$check)
        $launch=New-ScheduledTaskAction -Execute (Get-Command pwsh.exe).Source -Argument ('-NoProfile -WindowStyle Hidden -NonInteractive -ExecutionPolicy Bypass -File "'+$scriptFile+'" -Name '+$name) -WorkingDirectory $root
        $null=Register-ScheduledTask -TaskName $childTask -Principal $principal -Action $launch -Settings $settings -Description 'Disposable session protocol rejection checks, no triggers'
        $registered=$true
        Start-ScheduledTask -TaskName $childTask
        $deadline=[DateTime]::UtcNow.AddSeconds(15)
        $sawUnavailable=$false
        do {
            Start-Sleep -Milliseconds 100
            if([DateTime]::UtcNow -gt $deadline){throw 'Invalid peer test timeout'}
            $status=(Get-Snapshot).status
            if($status -eq 'ready'){throw 'Invalid peer published readiness'}
            if($status -eq 'unavailable'){$sawUnavailable=$true}
        }while((Get-ScheduledTask -TaskName $childTask).State -in 'Running','Queued')
        $result=(Get-ScheduledTaskInfo -TaskName $childTask).LastTaskResult
        $observed=@(Get-Content -LiteralPath ($scriptFile+'.result'))
        Write-Output "Negative client exit $result sawUnavailable=$sawUnavailable checks $($observed -join ',')"
        if($result -ne 0 -or !$sawUnavailable -or $observed[-1] -cne 'closed replay'){
            throw 'Incomplete invalid peer checks'
        }
        Wait-State waiting
        Write-Output 'PASS silent connection, version, unavailable desktop and replay rejection'
    }finally{
        if($registered){
            if((Get-ScheduledTask -TaskName $childTask).State -in 'Running','Queued'){Stop-ScheduledTask -TaskName $childTask}
            Unregister-ScheduledTask -TaskName $childTask -Confirm:$false
        }
        if(Test-Path $scriptFile){Remove-Item -LiteralPath $scriptFile}
        if(Test-Path ($scriptFile+'.result')){Remove-Item -LiteralPath ($scriptFile+'.result')}
    }
}
function Test-WorkerStatus([string]$expected,[switch]$Compact){
    $monitor.StandardInput.WriteLine('channel')
    $pending=$monitor.StandardOutput.ReadLineAsync()
    if(!$pending.Wait(2500) -or $pending.Result -cnotmatch '^TwinStatus-[a-f0-9]{32}$'){
        throw 'Missing observer channel'
    }
    $bin=Split-Path -Parent $exe
    $state=Join-Path $root "refuse\bridge-$id"
    $null=New-Item -ItemType Directory -Path $state -Force
    $info=[Diagnostics.ProcessStartInfo]::new()
    $info.UseShellExecute=$false
    $info.CreateNoWindow=$true
    $info.FileName=Join-Path $bin 'runtime\node.exe'
    $info.Arguments='"'+(Join-Path $bin 'src\main.mjs')+'" --machine Atlas-7 --state "'+$state+'"'
    if($Compact){$info.Arguments+=' --compact'}
    $info.Environment['TWIN_SESSION_CHANNEL']=$pending.Result
    $null=$info.Environment.Remove('NODE_OPTIONS')
    $null=$info.Environment.Remove('NODE_PATH')
    $info.RedirectStandardInput=$info.RedirectStandardOutput=$info.RedirectStandardError=$true
    $proc=[Diagnostics.Process]::Start($info)
    try{
        $proc.StandardInput.WriteLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"SessionCheck","version":"1"}}}')
        $proc.StandardInput.WriteLine('{"jsonrpc":"2.0","method":"notifications/initialized"}')
        $number=1
        foreach($ref in 'host.mcp.heart','host.system.info'){
            $tool='capabilities.read'
            $fields=@{ref=$ref}
            if($Compact){$tool='capabilities.define';$fields.mode='read'}
            $number++
            $req=@{jsonrpc='2.0';id=$number;method='tools/call';params=@{name=$tool;arguments=$fields}}
            $proc.StandardInput.WriteLine(($req | ConvertTo-Json -Depth 8 -Compress))
        }
        $proc.StandardInput.Close()
        $text=$proc.StandardOutput.ReadToEndAsync()
        if(!$proc.WaitForExit(5000) -or $proc.ExitCode -ne 0 -or !$text.Wait(1500)){throw 'Worker failed'}
        $rows=@($text.Result.Trim() -split '\r?\n' |ForEach-Object{$_|ConvertFrom-Json})
        if($rows.Count -ne 3 -or $rows[2].result.structuredContent.machine -cne 'Atlas-7'){throw 'Background call failed'}
        $view=$rows[1].result.structuredContent.desktop
        if($view.status -cne $expected -or @($view.PSObject.Properties.Name|Where-Object{$_ -notin 'status','ageMs'}).Count){
            throw "Unexpected desktop observation, expected $expected got $($view.status)"
        }
        Write-Output "PASS local MCP $expected ($tool), no identity disclosure, system.info available"
    }finally{
        if(!$proc.HasExited){$proc.Kill()}
        $proc.Dispose()
    }
}
function Stop-Agent {
    if(!$made){return}
    Stop-ScheduledTask -TaskName $task
    $limit=[DateTime]::UtcNow.AddSeconds(5)
    while((Get-ScheduledTask -TaskName $task).State -in 'Running','Queued'){
        if([DateTime]::UtcNow -gt $limit){throw 'Agent did not exit'}
        Start-Sleep -Milliseconds 100
    }
}
try {
    $monitor=Start-Monitor $sid
    Wait-State waiting
    $action=New-ScheduledTaskAction -Execute $exe -Argument "--session-agent $name $server" -WorkingDirectory (Split-Path $exe)
    $principal=New-ScheduledTaskPrincipal -UserId $person.UserName -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -MultipleInstances IgnoreNew
    Test-WorkerStatus waiting
    Test-InvalidPeers
    $null=Register-ScheduledTask -TaskName $task -Principal $principal -Action $action -Settings $settings -Description 'Temporary Twin session readiness check, no triggers'
    $made=$true
    Start-ScheduledTask -TaskName $task
    Wait-State ready
    Test-WorkerStatus ready -Compact
    if($CrashRecovery){
        function Get-DisposableAgent {
            $items=@(Get-CimInstance Win32_Process -Filter "Name='Sentionce.Service.exe'" | Where-Object {
                $_.ExecutablePath -eq $exe -and $_.SessionId -eq $person.SessionId -and
                $_.CommandLine.EndsWith("--session-presence $name $server",[StringComparison]::Ordinal)
            })
            if($items.Count -ne 1){throw 'Unverified test process'}
            return $items[0]
        }
        function Stop-DisposableWorker {
            $script:before=Get-DisposableAgent
            $process=Get-Process -Id $before.ProcessId
            try{
                $null=$process.Handle
                if($process.Path -ne $exe -or (Get-DisposableAgent).ProcessId -ne $process.Id){throw 'Agent changed'}
                $process.Kill()
                if(!$process.WaitForExit(3000)){throw 'Agent termination failed'}
            }finally{$process.Dispose()}
        }
        Stop-DisposableWorker
    }else{Stop-Agent}
    Wait-State waiting
    Test-WorkerStatus waiting -Compact
    if($CrashRecovery){
        Write-Output 'Waiting for automatic recovery without manual launch'
        Wait-State ready 15
        if((Get-DisposableAgent).ProcessId -eq $before.ProcessId){throw 'Expected replacement agent'}
        Test-WorkerStatus ready
        Write-Output 'PASS automatic presence worker recovery'
    }else{
        Start-ScheduledTask -TaskName $task
        Wait-State ready
    }
    Stop-Monitor
    $monitor=Start-Monitor $sid
    Wait-State ready
    Stop-Monitor
    $monitor=Start-Monitor 'S-1-5-19'
    1..12|ForEach-Object{
        Start-Sleep -Milliseconds 160
        if((Get-Snapshot).status -eq 'ready'){throw 'Wrong user accepted'}
    }
    if((Get-ScheduledTask -TaskName $task).State -ne 'Running'){throw 'Agent died during rejection'}
    Write-Output 'PASS wrong desktop identity excluded'
    Stop-Monitor
    $monitor=Start-Monitor $sid
    Wait-State ready
    if($CrashRecovery){
        # One restart used above. Allow exactly two more, then require a stopped parent.
        foreach($attempt in 2..4){
            Stop-DisposableWorker
            Wait-State waiting
            if($attempt -lt 4){Wait-State ready 12}
        }
        $limit=[DateTime]::UtcNow.AddSeconds(5)
        while((Get-ScheduledTask -TaskName $task).State -in 'Running','Queued'){
            if([DateTime]::UtcNow -gt $limit){throw 'Retry budget was not enforced'}
            Start-Sleep -Milliseconds 150
        }
        if((Get-ScheduledTaskInfo -TaskName $task).LastTaskResult -ne 1){throw 'Expected budget failure exit'}
        Test-WorkerStatus waiting
        Write-Output 'PASS retry ceiling and background availability'
    }
}finally{
    try{if($made){try{Stop-Agent}finally{Unregister-ScheduledTask -TaskName $task -Confirm:$false}}}
    finally{if($monitor){Stop-Monitor}}
}
if(Get-ScheduledTask -TaskName $task -ErrorAction SilentlyContinue){throw 'Task left behind'}
$limit=[DateTime]::UtcNow.AddSeconds(6)
do{
    $left=@(Get-CimInstance Win32_Process -Filter "Name='Sentionce.Service.exe'" |
        Where-Object {$_.ExecutablePath -eq $exe -and $_.CommandLine -like "*$name*"})
    if(!$left.Count){break}
    Start-Sleep -Milliseconds 150
}while([DateTime]::UtcNow -lt $limit)
if($left.Count){throw 'Orphan session test process'}
if((Get-VerificationPayload $exe).sha256 -cne $payload.sha256){throw 'Test payload changed'}
Write-Output "PASS session monitor and cleanup $($payload.sha256)"

# Offline build and foreground lifecycle only. Never registers a service.
param(
    [string]$NodeRuntime="$env:ProgramFiles\nodejs\node.exe",
    [string]$Executable,
    [switch]$ExpectElevationRefusal
)
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
. (Join-Path $PSScriptRoot 'VerificationPayload.ps1')
$nonce=[Guid]::NewGuid().ToString('N')
$run=Join-Path $root "refuse\service\$nonce"
$pipe="Sentionce-Test-$nonce"
$state=Join-Path $run 'state directory'
$cwd=Join-Path $run 'empty working directory'
New-Item -ItemType Directory -Path $state,$cwd -Force | Out-Null

function Start-Foreground($machine,$directory,[switch]$Compact,[string]$Witness){
    $start=New-Object Diagnostics.ProcessStartInfo
    $start.FileName=$Executable
    $start.WorkingDirectory=$cwd
    $start.UseShellExecute=$false
    $start.CreateNoWindow=$true
    $start.RedirectStandardInput=$start.RedirectStandardOutput=$start.RedirectStandardError=$true
    $start.Arguments="--foreground --service-name Twin.QA --machine $machine --state ""$directory"" --pipe $pipe"
    if($Compact){$start.Arguments+=' --compact'}
    if($Witness){$start.Arguments+=' --write-witness "'+$Witness+'"'}
    $start.EnvironmentVariables['PATH']=''
    $start.EnvironmentVariables['NODE_OPTIONS']='--invalid-test-flag'
    return [Diagnostics.Process]::Start($start)
}
function Stop-TestProcess($process){
    if(!$process.HasExited){$process.Kill()}
    $process.Dispose()
}
function Test-Rejected($machine,$directory,$expected,$witness){
    $process=Start-Foreground $machine $directory -Witness $witness
    try {
        if(!$process.WaitForExit(18000)){throw "Unexpected listener or hang for $expected"}
        $output=$process.StandardOutput.ReadToEnd()
        $reason=$process.StandardError.ReadToEnd().Trim()
        if($process.ExitCode -eq 0 -or $output -or $reason -cne $expected){
            throw "Expected $expected, got '$output' / '$reason' / $($process.ExitCode)"
        }
        Write-Output "Rejected $expected"
    } finally { Stop-TestProcess $process }
}
function Read-BoundedLine($reader){
    $pending=$reader.ReadLineAsync()
    if(!$pending.Wait(18000)){throw 'Response timeout'}
    if(!$pending.Result){throw 'Unexpected EOF'}
    return $pending.Result
}
function Invoke-Request($id,$method,$parameters,$expectedError){
    $request=@{jsonrpc='2.0';method=$method;params=$parameters}
    if($null -ne $id){$request.id=$id}
    $writer.WriteLine(($request | ConvertTo-Json -Depth 8 -Compress))
    if($null -eq $id){return}
    $reply=(Read-BoundedLine $reader) | ConvertFrom-Json
    if($reply.jsonrpc -ne '2.0' -or $reply.id -ne $id -or $reply.error -or !$reply.result){
        throw "$method failed"
    }
    if($expectedError){
        if(!$reply.result.isError -or $reply.result.structuredContent.code -cne $expectedError){
            throw "Expected $expectedError from $method"
        }
    } elseif($reply.result.isError){
        throw "$method failed"
    }
    return $reply.result
}
function Test-Stream([bool]$compact,[bool]$stop,[switch]$MissingWitness){
    $client=[IO.Pipes.NamedPipeClientStream]::new('.', $pipe, [IO.Pipes.PipeDirection]::InOut,
        [IO.Pipes.PipeOptions]::Asynchronous, [Security.Principal.TokenImpersonationLevel]::Identification)
    try {
        $client.Connect(5000)
        $utf8=[Text.UTF8Encoding]::new($false)
        $reader=[IO.StreamReader]::new($client,$utf8)
        $writer=[IO.StreamWriter]::new($client,$utf8)
        $writer.AutoFlush=$true
        $hello=Invoke-Request 1 'initialize' @{protocolVersion='2025-11-25';capabilities=@{};clientInfo=@{name='test';version='1'}}
        if($hello.serverInfo.name -cne 'Twin Atlas-7'){throw 'Wrong identity'}
        Invoke-Request $null 'notifications/initialized' @{}
        $names=(Invoke-Request 2 'tools/list' @{}).tools.name
        $arguments=@{ref='host.system.info'}
        if($compact){
            $tool='capabilities.define'
            $arguments.mode='read'
            $count=2
        } else {
            $tool='capabilities.read'
            $count=4
        }
        if($names.Count -ne $count -or $names -cnotcontains $tool){throw 'Wrong tools'}
        $info=Invoke-Request 3 'tools/call' @{name=$tool;arguments=$arguments}
        if($info.structuredContent.machine -cne 'Atlas-7'){throw 'Wrong system info'}
        if($MissingWitness){
            $read=@{name='capabilities.describe';arguments=@{ref='host.file.read'}}
            $before=(Invoke-Request 4 'tools/call' $read).structuredContent.revision
            $write=@{name='capabilities.run';arguments=@{
                ref='host.catalog.disable';target='Atlas-7';operationId='witness-absence-fixture'
                args=@{id='file.read';expectedRevision=$before}
            }}
            Invoke-Request 5 'tools/call' $write 'RECONCILIATION_REQUIRED' | Out-Null
            $after=(Invoke-Request 6 'tools/call' $read).structuredContent.revision
            if($before -cne $after){throw 'Catalog changed without its witness'}
        }
        if($stop){
            $process.StandardInput.Close()
            if(!$process.WaitForExit(8500) -or $process.ExitCode -ne 0){throw 'Active stop failed'}
            if($null -ne $reader.ReadLine()){throw 'Stream remained open'}
        }
        Write-Output "Stream OK ($tool, active stop $stop)"
    } finally { $client.Dispose() }
}

# Exercise the actual shutdown callbacks without contacting SCM or opening a pipe.
# The separate harness uses the freshly built DLL and never enters its payload.
function Test-ServiceStop {
    $fixture=Join-Path $run 'shutdown'
    New-Item -ItemType Directory -Path $fixture | Out-Null
    $project=Join-Path $fixture 'Shutdown.csproj'
    [IO.File]::WriteAllText($project,@'
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <OutputType>Exe</OutputType>
    <TargetFramework>net10.0-windows</TargetFramework>
    <ImplicitUsings>enable</ImplicitUsings>
  </PropertyGroup>
</Project>
'@)
    [IO.File]::WriteAllText((Join-Path $fixture 'Shutdown.cs'),@'
using System.Diagnostics;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Runtime.Loader;

var directory = Path.GetDirectoryName(args[0]);
AssemblyLoadContext.Default.Resolving += (context, name) =>
    context.LoadFromAssemblyPath(Path.Combine(directory, name.Name + ".dll"));
var assembly = Assembly.LoadFrom(Path.ChangeExtension(args[0], ".dll"));
var service = assembly.GetType("Sentionce.Service.TwinService", true);
var broker = assembly.GetType("Sentionce.Service.Broker", true);
const BindingFlags fields = BindingFlags.NonPublic | BindingFlags.Instance;
var field = service.GetField("host", fields);
var stop = service.GetMethod("OnStop", fields);
var shutdown = service.GetMethod("OnShutdown", fields);
var serviceId = "Twin.QA." + Guid.NewGuid().ToString("N");
var options = new[] { "--machine", "Atlas-7", "--state", args[1], "--pipe", "ShutdownFixture", "--service-name", serviceId };
var settingsType = assembly.GetType("Sentionce.Service.Settings", true);
var settings = settingsType.GetMethod("Parse").Invoke(null, new object[] {options});
void Verify(Task completion, int code)
{
    using var instance = (IDisposable)Activator.CreateInstance(service, new object[] {settings});
    if ((string)service.GetProperty("ServiceName").GetValue(instance) != serviceId)
        throw new Exception("Service name did not match parsed settings");
    var host = RuntimeHelpers.GetUninitializedObject(broker);
    // No native pipe handle, subprocess, or listener.
    var pipe = (NamedPipeServerStream)RuntimeHelpers.GetUninitializedObject(typeof(NamedPipeServerStream));
    broker.GetField("pipe", fields).SetValue(host, pipe);
    broker.GetField("stop", fields).SetValue(host, new CancellationTokenSource());
    broker.GetField("<Completion>k__BackingField", fields).SetValue(host, completion);
    field.SetValue(instance, host);
    var timer = Stopwatch.StartNew();
    stop.Invoke(instance, null);
    shutdown.Invoke(instance, null);
    var actual = (int)service.GetProperty("ExitCode").GetValue(instance);
    if (field.GetValue(instance) != null || actual != code || timer.Elapsed.TotalSeconds > 8.5)
        throw new Exception("Unexpected stop result " + actual + " after " + timer.Elapsed);
    Console.WriteLine("Stop callback OK " + actual);
}
Verify(Task.CompletedTask, 0);
Verify(Task.FromException(new IOException("synthetic")), 1064);
Verify(new TaskCompletionSource().Task, 1053);
'@)
    dotnet build $project -c Release --artifacts-path (Join-Path $fixture 'artifacts') --configfile $config --disable-build-servers -v:q -p:UseSharedCompilation=false
    if($LASTEXITCODE){throw 'Offline shutdown harness build failed'}
    $harness=Join-Path $fixture 'artifacts\bin\Shutdown\release\Shutdown.exe'
    $start=New-Object Diagnostics.ProcessStartInfo
    $start.FileName=$harness
    $start.UseShellExecute=$false
    $start.CreateNoWindow=$true
    $start.Arguments='"'+$Executable+'" "'+$state+'"'
    $test=[Diagnostics.Process]::Start($start)
    try {
        if(!$test.WaitForExit(12000) -or $test.ExitCode -ne 0){throw 'Shutdown callback test failed'}
    } finally { Stop-TestProcess $test }
}
$keys=@('DOTNET_CLI_HOME','DOTNET_CLI_TELEMETRY_OPTOUT','DOTNET_NOLOGO',
 'DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE','NUGET_PACKAGES','TEMP','TMP')
$original=@{}
foreach($key in $keys){$original[$key]=[Environment]::GetEnvironmentVariable($key)}
try {
    $env:TMP=$env:TEMP=$env:DOTNET_CLI_HOME=$run
    $env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
    $env:DOTNET_NOLOGO='1'
    $env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE='true'
    $env:NUGET_PACKAGES=Join-Path $run 'packages'
    if(!$Executable){
        $project=Join-Path $root 'service\Service.csproj'
        $config=Join-Path $root 'desktop\NuGet.Config'
        dotnet build $project -c Release --artifacts-path $run --configfile $config --disable-build-servers -v:q "-p:NodeRuntime=$NodeRuntime" -p:UseSharedCompilation=false
        if($LASTEXITCODE){throw 'Offline service build failed'}
        $Executable=Join-Path $run 'bin\Service\release\Sentionce.Service.exe'
        $folder=Split-Path $Executable -Parent
        $expected=@(Get-ServicePayloadPaths) + 'Sentionce.Service.pdb'
        $actual=@(Get-ChildItem -LiteralPath $folder -Recurse -File -Force | ForEach-Object {
            $_.FullName.Substring($folder.Length+1).Replace('\','/')
        })
        $diff=Compare-Object $expected $actual -CaseSensitive
        if($diff){throw "Unexpected service payload difference $($diff.InputObject)"}
        Test-ServiceStop
        # Only this invocation's disposable build can be changed.
        foreach($name in 'peer','job-worker','jobs'){
            $module=Join-Path $folder "src/$name.mjs"
            Move-Item -LiteralPath $module -Destination "$module.hidden"
            try { Test-Rejected Atlas-7 $state 'MISSING_PAYLOAD' }
            finally { Move-Item -LiteralPath "$module.hidden" -Destination $module }
        }
    }
    $Executable=(Get-Item -LiteralPath $Executable).FullName
    Write-Output "Executable $Executable"
    $witness=Join-Path $run 'independent write witness.sqlite'
    Test-Rejected Atlas-7 $state 'INVALID_CONFIG' 'relative-witness.sqlite'
    if($ExpectElevationRefusal){
        Test-Rejected Atlas-7 $state 'UNSAFE_IDENTITY' $witness
        if(Test-Path -LiteralPath $witness){throw 'Elevated preflight created a witness'}
        Test-Rejected Atlas-7 $state 'UNSAFE_IDENTITY'
        if(Get-ChildItem -LiteralPath $state -Force){throw 'Elevated preflight wrote state'}
        return
    }
    Test-Rejected Atlas-7 "$state-missing" 'INVALID_CONFIG'
    foreach($compact in @($false,$true)){
        $process=Start-Foreground Atlas-7 $state -Compact:$compact
        try {
            try { $ready=Read-BoundedLine $process.StandardOutput }
            catch {
                if(!$process.WaitForExit(1500)){throw}
                $code=$process.StandardError.ReadToEnd().Trim()
                if($code -cnotmatch '^[A-Z_]{2,64}$'){$code='UNKNOWN'}
                throw "Broker startup failed ($code, exit $($process.ExitCode))"
            }
            if($ready -cne "READY $pipe"){throw "Unexpected greeting $ready"}
            Test-Rejected Atlas-7 $state 'PIPE_UNAVAILABLE'
            Test-Stream $compact $false
            Test-Stream $compact (!$compact)
            if($compact){
                $process.StandardInput.Close()
                if(!$process.WaitForExit(8500) -or $process.ExitCode -ne 0){throw 'Idle stop failed'}
            }
        } finally { Stop-TestProcess $process }
    }
    Test-Rejected Borealis_2 $state 'PREFLIGHT_FAILED'
    $witnessState=Join-Path $run 'explicit witness state'
    New-Item -ItemType Directory -Path $witnessState | Out-Null
    $process=Start-Foreground Atlas-7 $witnessState -Witness $witness
    try {
        if((Read-BoundedLine $process.StandardOutput) -cne "READY $pipe"){throw 'Explicit witness launch failed'}
        Test-Stream $false $true
    } finally { Stop-TestProcess $process }
    if(!(Test-Path -LiteralPath $witness -PathType Leaf)){throw 'Explicit witness missing after enrollment'}
    if(Test-Path -LiteralPath "$witnessState.write-witness.sqlite"){throw 'Explicit witness fell back to default'}
    Move-Item -LiteralPath $witness -Destination "$witness.saved"
    try {
        $process=Start-Foreground Atlas-7 $witnessState -Witness $witness
        try {
            if((Read-BoundedLine $process.StandardOutput) -cne "READY $pipe"){throw 'Local reads unavailable without witness'}
            Test-Stream $false $true -MissingWitness
        } finally { Stop-TestProcess $process }
        if(Test-Path -LiteralPath $witness){throw 'Missing witness was recreated'}
        Write-Output 'Explicit witness forwarding and write refusal verified'
    } finally {
        if(!(Test-Path -LiteralPath $witness)){Move-Item -LiteralPath "$witness.saved" -Destination $witness}
    }
    if(Get-ChildItem -LiteralPath $cwd -Force){throw 'Unexpected working directory files'}
    Write-Output 'PASS service foreground lifecycle'
} finally {
    foreach($key in $keys){[Environment]::SetEnvironmentVariable($key,$original[$key])}
}

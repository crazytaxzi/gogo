#requires -Version 7.2
# Build a verified engineering candidate in a new directory on a local Windows x64 build host.
# Observed hashes pin this recipe's inputs. Upstream provenance and release signing remain separate.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Revision,
    [Parameter(Mandatory)][string]$WorkDirectory,
    [string]$SourceDirectory = (Split-Path -Parent $PSScriptRoot),
    [string]$PackageCache = $(if ($env:NUGET_PACKAGES) {$env:NUGET_PACKAGES} else {Join-Path $env:USERPROFILE '.nuget/packages'}),
    [string]$NodeRuntime = (Join-Path $env:ProgramFiles 'nodejs/node.exe'),
    [string]$DotnetRoot = (Join-Path $env:ProgramFiles 'dotnet')
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'ReviewedRevision.ps1')
$profile=Get-ReviewedRevision $Revision
$repo = (Resolve-Path -LiteralPath $SourceDirectory).Path
$work = [IO.Path]::GetFullPath($WorkDirectory)
if (!$IsWindows -or [Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture -ne 'X64') {throw 'Windows x64 is required'}
foreach ($path in @($repo,$work,$PackageCache,$NodeRuntime,$DotnetRoot)) {
    if ($path -notmatch '^[A-Za-z]:[\\/]' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path)).DriveType -ne 'Fixed') {
        throw 'Build inputs and output require local fixed drives'
    }
}
if (Test-Path -LiteralPath $work) {throw 'Choose a new work directory'}
$null=New-Item -ItemType Directory -Path $work
$source=Join-Path $work 'source'
$feed=Join-Path $work 'feed'
$null=New-Item -ItemType Directory -Path $source,$feed
$version=$profile.runtime
$sdk=$profile.sdk
$dotnet=Join-Path $DotnetRoot 'dotnet.exe'
$inputHashes=[Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
function Pin([string]$name,[string]$file,[string]$expected) {
    $found=(Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($found -ne $expected) {throw "Wrong SHA-256 for $name"}
    $inputHashes[$name]=$found
}
function Inventory([string]$root,[string[]]$names,[string]$output) {
    [Array]::Sort($names,[StringComparer]::Ordinal)
    $lines=foreach($name in $names) {
        (Get-FileHash -LiteralPath (Join-Path $root $name) -Algorithm SHA256).Hash.ToLowerInvariant()+'  '+$name
    }
    [IO.File]::WriteAllText($output,($lines -join "`n")+"`n",[Text.UTF8Encoding]::new($false))
}

# Copy only reviewed build inputs, so ambient targets and previous intermediate files cannot enter the build.
$paths=$profile.sourcePaths
foreach ($name in $paths) {
    $dest=Join-Path $source $name
    $null=[IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dest))
    [IO.File]::Copy((Join-Path $repo $name),$dest)
}
$sourceList=Join-Path $work 'source.sha256'
Inventory $source $paths $sourceList
Pin 'reviewed source manifest' $sourceList $profile.sourceSha256
$node=Join-Path $work 'node.exe'
[IO.File]::Copy($NodeRuntime,$node)
Pin 'Node win-x64' $node $profile.nodeSha256
Pin 'SDK MSBuild' (Join-Path $DotnetRoot "sdk/$sdk/MSBuild.dll") $profile.msbuildSha256
Pin 'ServiceController' (Join-Path $DotnetRoot "sdk/$sdk/runtimes/win/lib/net10.0/System.ServiceProcess.ServiceController.dll") $profile.controllerSha256
Pin 'win-x64 apphost' (Join-Path $DotnetRoot "packs/Microsoft.NETCore.App.Host.win-x64/$version/runtimes/win-x64/native/apphost.exe") $profile.apphostSha256
$archives=$profile.archives
foreach($id in $archives.Keys) {
    $name="$id.$version.nupkg"
    $dest=Join-Path $feed $name
    [IO.File]::Copy((Join-Path $PackageCache "$id/$version/$name"),$dest)
    Pin $name $dest $archives[$id]
}
$config=Join-Path $work 'NuGet.Config'
$escaped=[Security.SecurityElement]::Escape($feed)
[IO.File]::WriteAllText($config,"<configuration><packageSources><clear/><add key='offline' value='$escaped'/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders><auditSources><clear/></auditSources></configuration>")
[IO.File]::WriteAllText((Join-Path $source 'global.json'),"{`"sdk`":{`"version`":`"$sdk`",`"rollForward`":`"disable`"}}")
# Child process contract: explicit SDK, only reviewed files, isolated caches and no network feeds.
function Dotnet([string[]]$arguments) {
    $start=[Diagnostics.ProcessStartInfo]::new($dotnet)
    $start.UseShellExecute=$false
    $start.WorkingDirectory=$source
    $start.Environment.Clear()
    foreach($name in 'SystemRoot','SystemDrive','ComSpec','ProgramFiles','ProgramFiles(x86)','ProgramW6432','PROCESSOR_ARCHITECTURE','NUMBER_OF_PROCESSORS') {
        $value=[Environment]::GetEnvironmentVariable($name)
        if($value){$start.Environment[$name]=$value}
    }
    $homeDir=Join-Path $work 'home'
    $tempDir=Join-Path $work 'tmp'
    foreach($dir in $homeDir,$tempDir) {$null=[IO.Directory]::CreateDirectory($dir)}
    $settings=@{
        PATH="$DotnetRoot;$env:SystemRoot\System32"; TEMP=$tempDir;TMP=$tempDir;USERPROFILE=$homeDir;
        APPDATA="$homeDir\Roaming";LOCALAPPDATA="$homeDir\Local";DOTNET_CLI_HOME=$homeDir;DOTNET_ROOT=$DotnetRoot;
        NUGET_PACKAGES="$work\packages";DOTNET_CLI_TELEMETRY_OPTOUT='1';DOTNET_SKIP_FIRST_TIME_EXPERIENCE='1';
        DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE='1';DOTNET_GENERATE_ASPNET_CERTIFICATE='false';
        MSBUILDDISABLENODEREUSE='1';NUGET_CERT_REVOCATION_MODE='offline'
    }
    foreach($pair in $settings.GetEnumerator()) {$start.Environment[$pair.Key]=$pair.Value}
    foreach($arg in $arguments){$start.ArgumentList.Add($arg)}
    $p=[Diagnostics.Process]::Start($start)
    try {$p.WaitForExit(); if($p.ExitCode){throw "dotnet $($arguments[0]) failed ($($p.ExitCode))"}} finally {$p.Dispose()}
}
# The archive is reviewed by its explicit revision and input hashes. An unrelated
# enclosing repository must never supply compiler metadata for this source.
$common=@('-p:EnableSourceControlManagerQueries=false','-p:EnableSourceLink=false',
    "-p:SourceRevisionId=$Revision",'-p:IncludeSourceRevisionInInformationalVersion=true',
    '-p:Deterministic=true',"-p:PathMap=$work=/_/twin",'-p:SelfContained=true',"-p:RuntimeFrameworkVersion=$version","-p:NodeRuntime=$node",'-p:UseSharedCompilation=false',
    '-p:ImportDirectoryBuildProps=false','-p:ImportDirectoryBuildTargets=false','-p:ImportDirectoryPackagesProps=false',
    '-p:NuGetAudit=false','-p:TwinQA=false','-p:DebugType=None','-p:DebugSymbols=false')
foreach($target in 'service','desktop'){
    $project=$profile.projects[$target].file
    Dotnet (@('restore',$project,'--configfile',$config,'--runtime','win-x64','--no-http-cache')+$common)
    $out=Join-Path $work "payload/$target"
    Dotnet (@('publish',$project,'-c','Release','--runtime','win-x64','--self-contained','true','--no-restore','--output',$out)+$common)
    $assembly=$profile.projects[$target].assembly
    foreach($file in @("$assembly.exe","$assembly.dll","$assembly.runtimeconfig.json","$assembly.deps.json",'coreclr.dll','hostfxr.dll','runtime/node.exe','src/main.mjs')){
        if(!(Test-Path -LiteralPath (Join-Path $out $file) -PathType Leaf)){throw "Incomplete $target payload: $file"}
    }
    Pin "$target/node.exe" (Join-Path $out 'runtime/node.exe') $inputHashes['Node win-x64']
    if($target -eq 'desktop' -and !(Test-Path (Join-Path $out 'PresentationFramework.dll'))){throw 'WPF missing'}
    $published=@(Get-ChildItem -LiteralPath $out -File -Recurse -Force | ForEach-Object {[IO.Path]::GetRelativePath($out,$_.FullName).Replace('\','/')})
    if($published -match '(?i)(\.pdb$|\.cs$|\.csproj$|fixture|(^|/)(test|refuse|obj|bin|engineering)/)'){throw 'Unexpected development files in payload'}
    Inventory $out $published (Join-Path $work "$target.sha256")
}
$inputHashes|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $work 'inputs.json') -Encoding utf8NoBOM
'Verified engineering payloads in '+$work

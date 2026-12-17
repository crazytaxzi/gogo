# Verify engineering builds and local publish output. Does not install, sign, or start a service.
param([string]$NodeRuntime="$env:ProgramFiles\nodejs\node.exe")
$ErrorActionPreference='Stop'
$root=Split-Path $PSScriptRoot -Parent
$settings=@('DOTNET_CLI_HOME','DOTNET_CLI_TELEMETRY_OPTOUT','DOTNET_NOLOGO',
 'DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE','NUGET_PACKAGES','TEMP','TMP','NODE_OPTIONS','NODE_PATH')
$original=@{}
foreach($key in $settings){$original[$key]=[Environment]::GetEnvironmentVariable($key)}

function Invoke-DesktopCheck($exe,$cwd){
    $start=New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName=$exe
    $start.WorkingDirectory=$cwd
    $start.UseShellExecute=$false
    $start.Arguments='--self-test'
    $start.EnvironmentVariables['PATH']=''
    $proc=[Diagnostics.Process]::Start($start)
    try {
        if(!$proc.WaitForExit(30000)){
            if(!$proc.HasExited){$proc.Kill()}
            throw "Timeout for $exe"
        }
        return $proc.ExitCode
    } finally { $proc.Dispose() }
}

try {
    if($NodeRuntime -notmatch '^[A-Za-z]:\\' -or !(Test-Path -LiteralPath $NodeRuntime -PathType Leaf)){
        throw 'Provide an absolute local path to node.exe via -NodeRuntime'
    }
    $run=Join-Path $root ('refuse\wpf\build-'+[Guid]::NewGuid().ToString('N'))
    $cwd=Join-Path $run 'empty working directory'
    New-Item -ItemType Directory -Path $cwd -Force | Out-Null
    $env:DOTNET_CLI_HOME=$run
    $env:DOTNET_CLI_TELEMETRY_OPTOUT='1'
    $env:DOTNET_NOLOGO='1'
    $env:DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE='true'
    $env:NUGET_PACKAGES=Join-Path $run 'packages'
    $env:TMP=$env:TEMP=$run
    $env:NODE_OPTIONS=$env:NODE_PATH=''
    Write-Output "Engineering build $run"
    $project=Join-Path $root 'desktop\Twin.csproj'
    $config=Join-Path $root 'desktop\NuGet.Config'
    $modules=@('app','catalog','check','console','continuity','enrollment','incidents','job-worker','jobs','link','main','operations','peer','protocol','settings','tools')
    $sources=@($modules | ForEach-Object {"src\$_.mjs"}) + @('src\ui\console.js','src\ui\index.html','src\ui\style.css')
    foreach($variant in @('ordinary','qa')){
        $dir=Join-Path $run $variant
        $qa=$variant -eq 'qa'
        $flags=@("-p:TwinQA=$qa","-p:NodeRuntime=$NodeRuntime",'-p:UseSharedCompilation=false')
        dotnet build $project -c Release --artifacts-path $dir --configfile $config --disable-build-servers -v:q @flags
        if($LASTEXITCODE){throw "Build failed for $variant"}
        $bin=Join-Path $dir 'bin\Twin\release'
        $exe=Join-Path $bin 'Sentionce.Twin.exe'
        $node=Join-Path $bin 'runtime\node.exe'
        if((Get-FileHash -LiteralPath $node).Hash -ne (Get-FileHash -LiteralPath $NodeRuntime).Hash){
            throw 'Unexpected Node runtime'
        }
        $expected=$sources + @('runtime\node.exe','Sentionce.Twin.exe','Sentionce.Twin.dll','Sentionce.Twin.pdb',
            'Sentionce.Twin.deps.json','Sentionce.Twin.runtimeconfig.json')
        if($qa){$expected+='desktop\incident-fixture.mjs'}
        $actual=@(Get-ChildItem $bin -Recurse -File -Force | ForEach-Object {$_.FullName.Substring($bin.Length+1)})
        $diff=Compare-Object $expected $actual
        if($diff){throw "Unexpected payload difference for $variant $($diff.InputObject)"}
        $bytes=[IO.File]::ReadAllBytes((Join-Path $bin 'Sentionce.Twin.dll'))
        $hasMethod=[Text.Encoding]::ASCII.GetString($bytes).Contains('RunSmoke')
        if($hasMethod -ne $qa){throw 'Wrong QA mode'}
        $publish=Join-Path $dir 'publish-check'
        $log=dotnet publish $project -c Release --artifacts-path $dir --no-restore --disable-build-servers -v:q -o $publish @flags
        if($qa){
            if($LASTEXITCODE -eq 0 -or "$log" -notmatch 'TwinQA builds cannot be published'){
                throw "QA publish guard did not run. $log"
            }
            if((Test-Path $publish) -and (Get-ChildItem $publish -Recurse -File -Force)){
                throw 'QA publish wrote files before rejection'
            }
            Write-Output 'QA publish rejected before copying files'

            # Omitting TwinQA must not allow --no-build to publish the existing QA binaries.
            $stale=Join-Path $dir 'publish-stale'
            $log=dotnet publish $project -c Release --artifacts-path $dir --no-build --disable-build-servers -v:q -o $stale "-p:NodeRuntime=$NodeRuntime"
            if($LASTEXITCODE -eq 0 -or "$log" -notmatch 'Desktop publish requires a build'){
                throw "Stale QA publish guard did not run. $log"
            }
            if((Test-Path $stale) -and (Get-ChildItem $stale -Recurse -File -Force)){
                throw 'Stale QA publish wrote files before rejection'
            }
            Write-Output 'Rejected --no-build with TwinQA omitted on a QA artifacts path'
        } else {
            if($LASTEXITCODE){throw "Ordinary publish failed. $log"}
            $published=@(Get-ChildItem $publish -Recurse -File -Force | ForEach-Object {$_.FullName.Substring($publish.Length+1)})
            $allowed=@($expected | Where-Object {$_ -notlike '*.pdb'})
            $diff=Compare-Object $allowed $published
            if($diff){throw "Unexpected publish payload difference $($diff.InputObject)"}
            $dll=[IO.File]::ReadAllBytes((Join-Path $publish 'Sentionce.Twin.dll'))
            if([Text.Encoding]::ASCII.GetString($dll).Contains('RunSmoke')){throw 'Published QA method'}
            if((Invoke-DesktopCheck (Join-Path $publish 'Sentionce.Twin.exe') $cwd) -ne 2){
                throw 'Published executable accepted QA input'
            }
            Write-Output "Ordinary publish matched $($allowed.Count) production files and rejected QA input"
        }
        if($qa){
            $required=@($node) + @('console','app','job-worker','jobs' | ForEach-Object {Join-Path $bin "src\$_.mjs"})
            foreach($file in $required){
                Move-Item -LiteralPath $file -Destination "$file.hidden"
                try {
                    if((Invoke-DesktopCheck $exe $cwd) -ne 2){throw "Missing dependency accepted $file"}
                } finally { Move-Item -LiteralPath "$file.hidden" -Destination $file }
                Write-Output "Rejected missing $(Split-Path $file -Leaf)"
            }
        }
        if(Get-ChildItem $cwd -Force){throw 'Unexpected state before self-test'}
        $code=Invoke-DesktopCheck $exe $cwd
        Write-Output "$variant exit $code"
        if(!$qa){
            if($code -ne 2 -or (Get-ChildItem $cwd -Force)){throw 'Ordinary build accepted QA input or created state'}
            continue
        }
        $new=@(Get-ChildItem (Join-Path $cwd 'refuse\wpf') -Directory)
        if($new.Count -ne 1){throw 'Expected one fresh QA directory'}
        $proof=$new[0].FullName
        Write-Output "QA evidence $proof"
        if($code -ne 0){throw "QA failed. Inspect $proof"}
        foreach($name in @('PASS.txt','Overview.png','Activity.png','Toolbox.png','Alert.png','Incident.png','Settings.png')){
            if((Get-Item -LiteralPath (Join-Path $proof $name)).Length -eq 0){throw "Empty $name"}
        }
        Get-Content -LiteralPath (Join-Path $proof 'PASS.txt')
    }
} finally {
    foreach($key in $settings){[Environment]::SetEnvironmentVariable($key,$original[$key])}
}
# The final dotnet command intentionally failed the stale QA publish check.
if($MyInvocation.InvocationName -ne '.'){exit 0}

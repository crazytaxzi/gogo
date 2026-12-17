[CmdletBinding()]
param([string] $ExpectedCommit)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Assert-Runner([bool] $Condition, [string] $Code) {
    if (!$Condition) { throw [InvalidOperationException]::new($Code) }
}

function Assert-Directory([string] $Directory) {
    $item = Get-Item -LiteralPath $Directory -Force
    Assert-Runner ($item.PSIsContainer -and
        !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'UNSAFE_DIRECTORY'
}

function Assert-File([string] $File) {
    $item = Get-Item -LiteralPath $File -Force
    Assert-Runner (!$item.PSIsContainer -and
        !($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) 'UNSAFE_FILE'
}

function Invoke-RunnerProcess([string] $Executable, [string[]] $Arguments, [int] $Seconds) {
    $start = [Diagnostics.ProcessStartInfo]::new($Executable)
    $start.WorkingDirectory = $checkout
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $start.RedirectStandardInput = $true
    $start.RedirectStandardOutput = $true
    $start.RedirectStandardError = $true
    $start.StandardOutputEncoding = [Text.Encoding]::UTF8
    $start.StandardErrorEncoding = [Text.Encoding]::UTF8
    foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }

    # Allowlist only the environment needed by local tools. GitHub command files,
    # credentials, runtime injection variables and caller profiles stay with the parent.
    $start.Environment.Clear()
    foreach ($entry in $childEnvironment.GetEnumerator()) {
        $start.Environment[$entry.Key] = $entry.Value
    }

    $child = [Diagnostics.Process]::new()
    $child.StartInfo = $start
    try {
        Assert-Runner ($child.Start()) 'PROCESS_START_FAILED'
        $child.StandardInput.Close()
        $stdout = $child.StandardOutput.ReadToEndAsync()
        $stderr = $child.StandardError.ReadToEndAsync()
        if (!$child.WaitForExit($Seconds * 1000)) {
            if (!$child.HasExited) { $child.Kill($true) }
            [void] $child.WaitForExit(5000)
            throw [InvalidOperationException]::new('PROCESS_TIMEOUT')
        }
        $drained = [Threading.Tasks.Task]::WaitAll([Threading.Tasks.Task[]] @($stdout, $stderr), 5000)
        Assert-Runner $drained 'PROCESS_OUTPUT_TIMEOUT'
        return [pscustomobject] @{ ExitCode = $child.ExitCode; Stdout = $stdout.GetAwaiter().GetResult() }
    } finally {
        $child.Dispose()
    }
}

function Read-Git([string[]] $Arguments) {
    $result = Invoke-RunnerProcess $git $Arguments 30
    Assert-Runner ($result.ExitCode -eq 0) 'GIT_FAILED'
    return $result.Stdout
}

function Confirm-Checkout {
    $top = [IO.Path]::GetFullPath((Read-Git @('rev-parse', '--show-toplevel')).Trim())
    Assert-Runner ($top -ieq $checkout) 'CHECKOUT_ROOT_MISMATCH'
    $headCommit = (Read-Git @('rev-parse', '--verify', 'HEAD^{commit}')).Trim()
    Assert-Runner ($headCommit -ceq $ExpectedCommit) 'COMMIT_MISMATCH'
    $status = Read-Git @('status', '--porcelain=v1', '--untracked-files=no')
    Assert-Runner ($status.Length -eq 0) 'TRACKED_FILES_DIRTY'
}

function Confirm-TrackedFile([string] $RelativePath) {
    Assert-Runner ($trackedFiles -ccontains $RelativePath) 'UNTRACKED_INPUT'
    Assert-File (Join-Path $checkout $RelativePath)
}

$stage = 'preflight'
$runnerExit = 0
$ownedScratch = $false
try {
    Assert-Runner ($IsWindows -and [Runtime.InteropServices.RuntimeInformation]::OSArchitecture -eq 'X64') 'WINDOWS_X64_REQUIRED'
    Assert-Runner ($ExpectedCommit -cmatch '\A[0-9a-f]{40}\z') 'FULL_EXPECTED_COMMIT_REQUIRED'
    $checkout = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
    $location = Get-Location
    Assert-Runner ($location.Provider.Name -eq 'FileSystem' -and
        [IO.Path]::GetFullPath($location.ProviderPath) -ieq $checkout) 'RUN_FROM_CHECKOUT_ROOT'
    Assert-Directory $checkout

    if ($env:GITHUB_ACTIONS -eq 'true') {
        Assert-Runner (@('workflow_dispatch', 'push') -ccontains $env:GITHUB_EVENT_NAME -and
            $env:GITHUB_REPOSITORY -ceq 'crazytaxzi/gogo' -and
            $env:GITHUB_REF -ceq 'refs/heads/main' -and
            $env:GITHUB_ACTOR -ceq 'crazytaxzi' -and
            $env:GITHUB_TRIGGERING_ACTOR -ceq 'crazytaxzi' -and
            $env:GITHUB_SHA -ceq $ExpectedCommit -and
            $env:GITHUB_WORKSPACE -and
            [IO.Path]::GetFullPath($env:GITHUB_WORKSPACE) -ieq $checkout) 'EVENT_NOT_ALLOWED'
    }

    $git = (Get-Command git.exe -CommandType Application).Source
    $node = (Get-Command node.exe -CommandType Application).Source
    $dotnet = (Get-Command dotnet.exe -CommandType Application).Source
    $childEnvironment = @{}
    foreach ($key in @('SystemRoot', 'SystemDrive', 'WINDIR', 'ComSpec', 'ProgramFiles',
            'ProgramFiles(x86)', 'ProgramW6432', 'PROCESSOR_ARCHITECTURE')) {
        $value = [Environment]::GetEnvironmentVariable($key)
        if ($value) { $childEnvironment[$key] = $value }
    }
    $toolDirectories = @($git, $node, $dotnet) | ForEach-Object { [IO.Path]::GetDirectoryName($_) }
    $systemDirectory = Join-Path $env:SystemRoot 'System32'
    $windowsPowerShell = Join-Path $systemDirectory 'WindowsPowerShell\v1.0'
    $childEnvironment['Path'] = (@($toolDirectories) + @($systemDirectory, $windowsPowerShell)) -join ';'
    $childEnvironment['GIT_CONFIG_NOSYSTEM'] = '1'
    $childEnvironment['GIT_CONFIG_GLOBAL'] = 'NUL'
    $childEnvironment['GIT_OPTIONAL_LOCKS'] = '0'

    $stage = 'scratch'
    $scratchParent = Join-Path $checkout 'refuse'
    [void] [IO.Directory]::CreateDirectory($scratchParent)
    Assert-Directory $scratchParent
    $scratch = Join-Path $scratchParent ('a04-' + [guid]::NewGuid().ToString('N'))
    Assert-Runner (!(Test-Path -LiteralPath $scratch)) 'SCRATCH_ALREADY_EXISTS'
    [void] [IO.Directory]::CreateDirectory($scratch)
    $ownedScratch = $true
    Assert-Directory $scratch
    $tempRoot = Join-Path $scratch 'tmp'
    $profileRoot = Join-Path $scratch 'profile'
    $roaming = Join-Path $profileRoot 'AppData/Roaming'
    $local = Join-Path $profileRoot 'AppData/Local'
    $packageCache = Join-Path $scratch 'nuget'
    $offlineSource = Join-Path $scratch 'offline-source'
    $verifierRoot = Join-Path $scratch 'scripts'
    foreach ($directory in @($tempRoot, $roaming, $local, $packageCache, $offlineSource, $verifierRoot)) {
        [void] [IO.Directory]::CreateDirectory($directory)
    }
    $childEnvironment['TEMP'] = $tempRoot
    $childEnvironment['TMP'] = $tempRoot
    $childEnvironment['TMPDIR'] = $tempRoot
    $childEnvironment['A04_TEST_ROOT'] = $scratch
    $childEnvironment['USERPROFILE'] = $profileRoot
    $childEnvironment['APPDATA'] = $roaming
    $childEnvironment['LOCALAPPDATA'] = $local
    $childEnvironment['DOTNET_CLI_HOME'] = $profileRoot
    $childEnvironment['NUGET_PACKAGES'] = $packageCache
    $childEnvironment['DOTNET_CLI_WORKLOAD_UPDATE_NOTIFY_DISABLE'] = 'true'
    $childEnvironment['DOTNET_CLI_TELEMETRY_OPTOUT'] = '1'
    $childEnvironment['DOTNET_NOLOGO'] = '1'

    $stage = 'checkout'
    Confirm-Checkout
    $trackedOutput = Read-Git @('ls-files', '-z', '--', ':(glob)test/*.test.mjs',
        'engineering/workspace/workspace.test.mjs', 'desktop/NuGet.Config', 'service/Service.csproj',
        'scripts/NativeContracts.mjs', 'scripts/Verify-Inventory.mjs', 'scripts/Verify-Replay.mjs', 'scripts/Verify-Transfer.mjs',
        'scripts/Verify-Peer-Transfer.mjs')
    $trackedFiles = $trackedOutput.Split([char] 0, [StringSplitOptions]::RemoveEmptyEntries)
    $testFiles = @($trackedFiles | Where-Object { $_ -clike 'test/*.test.mjs' } | Sort-Object)
    Assert-Runner ($testFiles.Count -gt 0) 'NO_TEST_FILES'
    foreach ($testFile in $testFiles) {
        Assert-Runner ($testFile -cmatch '\Atest/[A-Za-z0-9][A-Za-z0-9._-]*\.test\.mjs\z') 'UNSAFE_TEST_NAME'
        Confirm-TrackedFile $testFile
    }
    $workspaceTest = 'engineering/workspace/workspace.test.mjs'
    if ((Test-Path -LiteralPath $workspaceTest) -or $trackedFiles -ccontains $workspaceTest) {
        Confirm-TrackedFile $workspaceTest
        $testFiles += $workspaceTest
    }

    $stage = 'node-runtime'
    $nodeInfo = Invoke-RunnerProcess $node @('--version') 20
    $nodeVersion = $nodeInfo.Stdout.Trim()
    Assert-Runner ($nodeInfo.ExitCode -eq 0 -and $nodeVersion -cmatch '\Av[0-9]+\.[0-9]+\.[0-9]+\z') 'NODE_VERSION_INVALID'
    $version = [version] $nodeVersion.Substring(1)
    Assert-Runner (($version.Major -eq 24 -and $version -ge [version] '24.24.0') -or
        $version -eq [version] '26.13.0') 'NODE_VERSION_UNSUPPORTED'
    $probe = @'
const {DatabaseSync} = require('node:sqlite');
const db = new DatabaseSync(':memory:');
db.exec("CREATE VIRTUAL TABLE probe USING fts5(body); INSERT INTO probe VALUES ('runner');");
const count = db.prepare("SELECT count(*) AS count FROM probe WHERE probe MATCH 'runner'").get().count;
db.close();
if (process.platform !== 'win32' || process.arch !== 'x64' || count !== 1) process.exitCode = 1;
'@
    $probeResult = Invoke-RunnerProcess $node @('-e', $probe) 20
    Assert-Runner ($probeResult.ExitCode -eq 0) 'NODE_SQLITE_FTS_UNAVAILABLE'

    $stage = 'node-tests'
    $testArguments = @('--test', '--test-reporter=tap', '--test-concurrency=4', '--test-timeout=120000', '--') + $testFiles
    $testResult = Invoke-RunnerProcess $node $testArguments 360
    $testNames = @($testFiles | ForEach-Object { [IO.Path]::GetFileName($_) })
    $testReport = [ordered] @{ stage = $stage; files = $testNames }
    foreach ($name in @('pass', 'fail', 'cancelled', 'skipped')) {
        $totals = [regex]::Matches($testResult.Stdout, "(?m)^# $name ([0-9]{1,9})\r?$")
        Assert-Runner ($totals.Count -eq 1) 'TEST_SUMMARY_INVALID'
        $testReport[$name] = [int] $totals[0].Groups[1].Value
    }
    $testsPassed = $testResult.ExitCode -eq 0 -and $testReport['fail'] -eq 0 -and
        $testReport['cancelled'] -eq 0 -and $testReport['pass'] -gt 0
    $testReport['status'] = if ($testsPassed) { 'PASS' } else { 'FAIL' }
    $testReport | ConvertTo-Json -Compress
    Assert-Runner $testsPassed 'TEST_GATE_FAILED'

    $stage = 'offline-publish'
    $serviceProject = 'service/Service.csproj'
    $nugetConfig = 'desktop/NuGet.Config'
    Confirm-TrackedFile $serviceProject
    Confirm-TrackedFile $nugetConfig
    [xml] $config = [IO.File]::ReadAllText((Join-Path $checkout $nugetConfig))
    Assert-Runner ($config.SelectNodes('/configuration/*').Count -eq 2) 'NUGET_CONFIG_NOT_OFFLINE'
    foreach ($section in @('packageSources', 'auditSources')) {
        $entries = $config.SelectNodes("/configuration/$section/*")
        Assert-Runner ($entries.Count -eq 1 -and $entries[0].Name -ceq 'clear') 'NUGET_CONFIG_NOT_OFFLINE'
    }
    $packageRoot = Join-Path $scratch 'package'
    $artifactsRoot = Join-Path $scratch 'artifacts'
    $publishArguments = @('publish', $serviceProject, '-c', 'Release', '--artifacts-path', $artifactsRoot,
        '-o', $packageRoot, '--configfile', $nugetConfig, '--disable-build-servers', '-v:q',
        '--self-contained', 'false', '-p:UseSharedCompilation=false', '-p:DebugType=None',
        '-p:DebugSymbols=false', '-p:NuGetAudit=false', "-p:RestoreSources=$offlineSource",
        '-p:RestoreAdditionalProjectSources=', "-p:NodeRuntime=$node")
    $publish = Invoke-RunnerProcess $dotnet $publishArguments 240
    Assert-Runner ($publish.ExitCode -eq 0) 'PUBLISH_FAILED'
    $serviceExe = Join-Path $packageRoot 'Sentionce.Service.exe'
    foreach ($entry in @($serviceExe, (Join-Path $packageRoot 'runtime/node.exe'),
            (Join-Path $packageRoot 'src/main.mjs'))) {
        Assert-File $entry
    }
    Write-Output '{"stage":"offline-publish","status":"PASS"}'

    $stage = 'packaged-inventory'
    $inventoryScript = 'scripts/Verify-Inventory.mjs'
    $contractsScript = 'scripts/NativeContracts.mjs'
    Confirm-TrackedFile $inventoryScript
    Confirm-TrackedFile $contractsScript
    $localInventory = Join-Path $verifierRoot 'Verify-Inventory.mjs'
    Copy-Item -LiteralPath $inventoryScript -Destination $localInventory
    Copy-Item -LiteralPath $contractsScript -Destination (Join-Path $verifierRoot 'NativeContracts.mjs')
    $inventory = Invoke-RunnerProcess $node @($localInventory, $serviceExe) 240
    $inventoryFailure = 'INVENTORY_VERIFICATION_FAILED'
    Assert-Runner ($inventory.ExitCode -eq 0 -and $inventory.Stdout.Length -le 4096 -and
        [Text.Encoding]::UTF8.GetByteCount($inventory.Stdout) -le 4096 -and
        $inventory.Stdout -cmatch '\A\{[^\r\n]*\}(?:\r?\n)?\z') $inventoryFailure
    $expectedNativeCount = 34
    $expectedProfiles = @('standard', 'compact')
    $seenProfiles = @()
    $inventoryDocument = $null
    try {
        $inventoryDocument = [System.Text.Json.JsonDocument]::Parse($inventory.Stdout, [System.Text.Json.JsonDocumentOptions]::new())
        $summary = $inventoryDocument.RootElement
        $summaryNames = @(foreach ($property in $summary.EnumerateObject()) { $property.Name })
        Assert-Runner ($summaryNames.Count -eq 2 -and $summaryNames -ccontains 'inventory' -and
            $summaryNames -ccontains 'profiles' -and $summary.GetProperty('inventory').GetString() -ceq 'PASS') $inventoryFailure
        $profiles = $summary.GetProperty('profiles')
        Assert-Runner ($profiles.GetArrayLength() -eq $expectedProfiles.Count) $inventoryFailure
        foreach ($inventoryProfile in $profiles.EnumerateArray()) {
            $names = @(foreach ($property in $inventoryProfile.EnumerateObject()) { $property.Name })
            Assert-Runner (@($names -ceq 'profile').Count -eq 1 -and
                @($names -ceq 'nativeContracts').Count -eq 1 -and
                @($names -ceq 'processStop').Count -eq 1) $inventoryFailure
            $name = $inventoryProfile.GetProperty('profile').GetString()
            Assert-Runner ($expectedProfiles -ccontains $name -and $seenProfiles -cnotcontains $name -and
                $inventoryProfile.GetProperty('nativeContracts').GetInt32() -eq $expectedNativeCount -and
                $inventoryProfile.GetProperty('processStop').ValueKind -eq
                    [System.Text.Json.JsonValueKind]::True) $inventoryFailure
            $seenProfiles += $name
        }
    } catch {
        throw [InvalidOperationException]::new($inventoryFailure)
    } finally {
        if ($null -ne $inventoryDocument) { $inventoryDocument.Dispose() }
    }
    [ordered] @{ stage = $stage; status = 'PASS'; nativeContracts = $expectedNativeCount;
        profileCount = $seenProfiles.Count } | ConvertTo-Json -Compress

    $stage = 'packaged-replay'
    $replayScript = 'scripts/Verify-Replay.mjs'
    Confirm-TrackedFile $replayScript
    $localReplay = Join-Path $verifierRoot 'Verify-Replay.mjs'
    Copy-Item -LiteralPath $replayScript -Destination $localReplay
    $replay = Invoke-RunnerProcess $node @($localReplay, $serviceExe, '--stdio') 120
    Assert-Runner ($replay.ExitCode -eq 0) 'REPLAY_VERIFICATION_FAILED'
    Write-Output '{"stage":"packaged-replay","status":"PASS"}'

    $stage = 'packaged-transfer'
    $transferScript = 'scripts/Verify-Transfer.mjs'
    Confirm-TrackedFile $transferScript
    $localTransfer = Join-Path $verifierRoot 'Verify-Transfer.mjs'
    Copy-Item -LiteralPath $transferScript -Destination $localTransfer
    $transferResult = Invoke-RunnerProcess $node @($localTransfer, $serviceExe) 120
    Assert-Runner ($transferResult.ExitCode -eq 0 -and
        $transferResult.Stdout.Trim() -ceq '{"stage":"packaged-transfer","status":"PASS"}') 'TRANSFER_VERIFICATION_FAILED'
    Write-Output '{"stage":"packaged-transfer","status":"PASS"}'

    $stage = 'packaged-peer-transfer'
    $peerScript = 'scripts/Verify-Peer-Transfer.mjs'
    Confirm-TrackedFile $peerScript
    $localPeer = Join-Path $verifierRoot 'Verify-Peer-Transfer.mjs'
    Copy-Item -LiteralPath $peerScript -Destination $localPeer
    $peerResult = Invoke-RunnerProcess $node @($localPeer, $serviceExe) 120
    Assert-Runner ($peerResult.ExitCode -eq 0 -and
        $peerResult.Stdout.Trim() -ceq '{"stage":"packaged-peer-transfer","status":"PASS"}') 'PEER_TRANSFER_VERIFICATION_FAILED'
    Write-Output '{"stage":"packaged-peer-transfer","status":"PASS"}'

    $stage = 'checkout-after-verification'
    Confirm-Checkout
} catch {
    $failure = $_.Exception.Message
    if ($failure -cnotmatch '\A[A-Z][A-Z0-9_]+\z') { $failure = 'RUNNER_ERROR' }
    [ordered] @{ stage = $stage; status = 'FAIL'; code = $failure } | ConvertTo-Json -Compress
    $runnerExit = 1
} finally {
    if ($ownedScratch) {
        try {
            Assert-Directory $scratchParent
            Assert-Directory $scratch
            [IO.Directory]::Delete($scratch, $true)
        } catch {
            Write-Output '{"stage":"cleanup","status":"FAIL","code":"SCRATCH_CLEANUP_FAILED"}'
            $runnerExit = 1
        }
    }
}

if ($runnerExit -eq 0) { Write-Output '{"stage":"runner","status":"PASS"}' }
exit $runnerExit

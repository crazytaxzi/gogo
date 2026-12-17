# Stable, relative engineering evidence. This is not a release signature.
function Get-ServicePayloadPaths {
    $modules=@('app','catalog','check','continuity','enrollment','incidents','job-worker','jobs','link',
        'main','operations','peer','protocol','settings','tools')
    $binaries=@('Sentionce.Service.exe','Sentionce.Service.dll','Sentionce.Service.deps.json',
        'Sentionce.Service.runtimeconfig.json','System.Diagnostics.EventLog.dll',
        'System.ServiceProcess.ServiceController.dll','runtime/node.exe')
    $binaries + @($modules | ForEach-Object {"src/$_.mjs"})
}

function Get-VerificationPayload([string]$Executable) {
    $folder=Split-Path -Parent $Executable
    $map=[Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach($file in (Get-ChildItem -LiteralPath $folder -File -Recurse -Force)){
        if($file.Extension -eq '.pdb'){continue}
        $relative=$file.FullName.Substring($folder.Length+1).Replace('\','/')
        $map.Add($relative,(Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash)
    }
    foreach($needed in 'Sentionce.Service.exe','Sentionce.Service.dll','runtime/node.exe','src/main.mjs','src/app.mjs','src/jobs.mjs','src/job-worker.mjs'){
        if(!$map.ContainsKey($needed)){throw "Incomplete payload, missing $needed"}
    }
    $list=foreach($key in $map.Keys){"$($map[$key])  $key"}
    $bytes=[Text.Encoding]::UTF8.GetBytes(($list -join [char]10))
    return [pscustomobject]@{sha256=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes));files=$map}
}

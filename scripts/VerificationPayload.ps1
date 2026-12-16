# Stable, relative engineering evidence. This is not a release signature.
function Get-VerificationPayload([string]$Executable) {
    $folder=Split-Path -Parent $Executable
    $map=[Collections.Generic.SortedDictionary[string,string]]::new([StringComparer]::Ordinal)
    foreach($file in (Get-ChildItem -LiteralPath $folder -File -Recurse -Force)){
        if($file.Extension -eq '.pdb'){continue}
        $relative=$file.FullName.Substring($folder.Length+1).Replace('\','/')
        $map.Add($relative,(Get-FileHash -Algorithm SHA256 -LiteralPath $file.FullName).Hash)
    }
    foreach($needed in 'Sentionce.Service.exe','Sentionce.Service.dll','runtime/node.exe','src/main.mjs','src/app.mjs'){
        if(!$map.ContainsKey($needed)){throw "Incomplete payload, missing $needed"}
    }
    $list=foreach($key in $map.Keys){"$($map[$key])  $key"}
    $bytes=[Text.Encoding]::UTF8.GetBytes(($list -join [char]10))
    return [pscustomobject]@{sha256=[Convert]::ToHexString([Security.Cryptography.SHA256]::HashData($bytes));files=$map}
}

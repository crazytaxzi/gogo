# MSIs produced here use only normalized ASCII relative paths. Validate both long
# and generated 8.3 names in each directory before passing names to MSI or MakeCab.
function Get-PayloadIdentifier([string]$path) {
    $bytes=[Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes("Sentionce:Engineering:x64:v1:$path"))
    return [Convert]::ToHexString($bytes).Substring(0,32)
}
function Get-PayloadLayout([string]$Manifest,[string]$Target,[int]$PreviousCount) {
    if($Target -cnotin 'service','desktop'){throw 'Invalid payload target'}
    $entries=[Collections.Generic.List[object]]::new()
    $dirs=[Collections.Generic.Dictionary[string,object]]::new([StringComparer]::Ordinal)
    $names=[Collections.Generic.Dictionary[string,string]]::new([StringComparer]::OrdinalIgnoreCase)
    function Reserve([string]$parent,[string]$long,[string]$short,[string]$kind) {
        $owner="$kind/$parent/$long"
        foreach($name in @($long,$short)){
            $key="$parent/$name"
            if($names.ContainsKey($key) -and $names[$key] -cne $owner){throw 'Ambiguous payload name or MSI short alias'}
            $names[$key]=$owner
        }
    }
    $previous=$null
    foreach($line in [IO.File]::ReadAllLines($Manifest)){
        if($line -cnotmatch '\A([a-f0-9]{64})  ([A-Za-z0-9_-][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_-][A-Za-z0-9_.-]*)*)\z'){throw 'Invalid normalized relative payload path'}
        $hash=$Matches[1]; $rel=$Matches[2]
        if($null -ne $previous -and [StringComparer]::Ordinal.Compare($previous,$rel) -ge 0){throw 'Duplicate or unordered manifest path'}
        $previous=$rel
        $segments=("$Target/$rel").Split('/')
        $parent=''; $parentId='INSTALLDIR'
        for($i=0;$i -lt $segments.Length;$i++){
            $long=$segments[$i]
            if($long.Length -gt 240 -or $long.EndsWith('.') -or $long -imatch '\A(?:CON|PRN|AUX|NUL|COM[0-9]|LPT[0-9])(?:\.|\z)'){throw 'Invalid Windows payload component'}
            $path=("$parent/$long").TrimStart('/')
            if($i -eq $segments.Length-1){break}
            if(!$dirs.ContainsKey($path)){
                $id='D'+(Get-PayloadIdentifier $path)
                $short=$id.Substring(0,8)
                Reserve $parent $long $short 'dir'
                $dirs.Add($path,[pscustomobject]@{id=$id;parent=$parentId;name="$short|$long"})
            }
            $parent=$path; $parentId=$dirs[$path].id
        }
        $seq=$PreviousCount+$entries.Count+1
        $short='F'+$seq.ToString('0000000')+'.BIN'
        Reserve $parent $long $short 'file'
        $id=Get-PayloadIdentifier "$Target/$rel"
        $entries.Add([pscustomobject]@{relative=$rel;hash=$hash;name="$short|$long";id="F$id";component="C$id";parent=$parentId;seq=$seq})
    }
    if(!$entries.Count){throw 'Empty payload inventory'}
    return [pscustomobject]@{entries=$entries;directories=$dirs;target=$Target}
}

function Assert-LocalTreePath([string]$path) {
    $full=[IO.Path]::GetFullPath($path)
    if($full -notmatch '^[A-Za-z]:\\' -or [IO.DriveInfo]::new([IO.Path]::GetPathRoot($full)).DriveType -ne 'Fixed'){throw 'Expected local fixed-drive path'}
    for($item=$full;$item;$item=[IO.Path]::GetDirectoryName($item)){
        $attrs=[IO.File]::GetAttributes($item)
        if($attrs -band [IO.FileAttributes]::ReparsePoint){throw 'Reparse points cannot supply package files'}
    }
}
function Assert-StagedInventory([string]$root,$layout) {
    Assert-LocalTreePath $root
    $expected=[Collections.Generic.HashSet[string]]::new([StringComparer]::Ordinal)
    foreach($entry in $layout.entries){[void]$expected.Add($entry.relative)}
    $stack=[Collections.Generic.Stack[string]]::new()
    $stack.Push($root)
    while($stack.Count){
        foreach($path in [IO.Directory]::GetFileSystemEntries($stack.Pop())){
            $attr=[IO.File]::GetAttributes($path)
            if($attr -band [IO.FileAttributes]::ReparsePoint){throw 'Reparse point in staged inventory'}
            if($attr -band [IO.FileAttributes]::Directory){
                $directory=[IO.Path]::GetRelativePath($root,$path).Replace('\','/')
                if(!$layout.directories.ContainsKey("$($layout.target)/$directory")){throw 'Unreviewed staged directory'}
                $stack.Push($path);continue
            }
            $name=[IO.Path]::GetRelativePath($root,$path).Replace('\','/')
            if(!$expected.Remove($name)){throw 'Unexpected file or case alias in staged inventory'}
        }
    }
    if($expected.Count){throw 'Incomplete staged inventory'}
}

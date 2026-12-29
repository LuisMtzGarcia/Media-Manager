# Shared, side-effect-free-by-default helpers for restart-safe local service startup.
# Dot-source this file; it defines functions only and does not touch services or files.
# Production adapters use Windows process/listener cmdlets. Tests inject synthetic adapters.

if(-not (Get-Command Start-RecoveryDetachedProcess -ErrorAction SilentlyContinue)){
    $detachedLaunchPath=Join-Path $PSScriptRoot 'detached-launch.ps1'
    if(Test-Path -LiteralPath $detachedLaunchPath -PathType Leaf){. $detachedLaunchPath}
}

function Get-RecoveryField {
    param($Object, [string]$Name)
    if($null -eq $Object){return $null}
    if($Object -is [hashtable]){
        if($Object.ContainsKey($Name)){return $Object[$Name]}
        return $null
    }
    $property=$Object.PSObject.Properties[$Name]
    if($null -ne $property){return $property.Value}
    return $null
}

function Get-RecoveryRehearsalEnvironmentVariables {
    $variables=@()
    $all=[Environment]::GetEnvironmentVariables()
    foreach($key in @($all.Keys)){
        $name=[string]$key
        if(-not $name.StartsWith('MM_REHEARSAL_',[StringComparison]::OrdinalIgnoreCase)){continue}
        $value=[string]$all[$key]
        if([string]::IsNullOrEmpty($value)){continue}
        $variables+=[pscustomobject]@{ Name=$name; Value=$value }
    }
    return $variables
}

function Test-RecoveryRehearsalMode {
    $variables=@(Get-RecoveryRehearsalEnvironmentVariables)
    if($variables.Count -eq 0){return $false}
    $mode=[Environment]::GetEnvironmentVariable('MM_REHEARSAL_MODE')
    if($mode -cne '1'){
        throw "Invalid rehearsal configuration: MM_REHEARSAL_MODE must be exactly '1' when any MM_REHEARSAL_* variable is set"
    }
    $rootRaw=[Environment]::GetEnvironmentVariable('MM_REHEARSAL_ROOT')
    if([string]::IsNullOrWhiteSpace($rootRaw)){
        throw 'Invalid rehearsal configuration: MM_REHEARSAL_ROOT is required when any MM_REHEARSAL_* variable is set'
    }
    if(-not [IO.Path]::IsPathRooted($rootRaw)){
        throw "Invalid rehearsal configuration: MM_REHEARSAL_ROOT must be a full path: $rootRaw"
    }
    try{$rootFull=[IO.Path]::GetFullPath($rootRaw)}catch{
        throw "Invalid rehearsal configuration: MM_REHEARSAL_ROOT is not a valid path: $rootRaw"
    }
    if(-not (Test-Path -LiteralPath $rootFull -PathType Container)){
        throw "Invalid rehearsal configuration: MM_REHEARSAL_ROOT does not exist: $rootFull"
    }
    $root=Get-RecoveryCanonicalPath -Path $rootFull
    $scriptsRoot=Get-RecoveryCanonicalPath -Path $PSScriptRoot
    $expectedRoot=Split-Path -Parent $scriptsRoot
    if(-not (Test-RecoveryPathEqual $expectedRoot $root)){
        throw "Invalid rehearsal configuration: scripts root $expectedRoot does not equal MM_REHEARSAL_ROOT $root"
    }
    $runtime=Join-Path $root '.runtime'
    if(Test-Path -LiteralPath $runtime){
        $runtimeItem=Get-Item -LiteralPath $runtime -Force -ErrorAction Stop
        if($null -eq $runtimeItem -or -not $runtimeItem.PSIsContainer){
            throw "Invalid rehearsal configuration: .runtime is not a directory: $runtime"
        }
        $resolvedRuntime=Get-RecoveryCanonicalPath -Path $runtime
        if(-not (Test-RecoveryPathUnderRoot -Path $resolvedRuntime -Root $root)){
            throw "Invalid rehearsal configuration: .runtime resolves outside rehearsal root: $resolvedRuntime"
        }
        foreach($child in @(Get-ChildItem -LiteralPath $runtime -Force -ErrorAction Stop)){
            $linkType=Get-RecoveryItemLinkType $child
            $reparse=Test-RecoveryReparseItem $child
            if(-not ($reparse -or -not [string]::IsNullOrEmpty($linkType))){continue}
            $resolvedChild=$null
            try{$resolvedChild=Get-RecoveryCanonicalPath -Path $child.FullName}catch{
                throw "Invalid rehearsal configuration: .runtime child $($child.Name) is an unresolvable link"
            }
            if(-not (Test-RecoveryPathUnderRoot -Path $resolvedChild -Root $root)){
                throw "Invalid rehearsal configuration: .runtime child $($child.Name) links outside rehearsal root: $resolvedChild"
            }
        }
    }
    return $true
}

function Get-RecoveryRehearsalPort {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)][int]$Default
    )
    if(-not (Test-RecoveryRehearsalMode)){return $Default}
    $raw=[Environment]::GetEnvironmentVariable('MM_REHEARSAL_'+$Name)
    if([string]::IsNullOrWhiteSpace($raw)){throw "Rehearsal port MM_REHEARSAL_$Name is required in rehearsal mode"}
    $value=0
    if(-not [int]::TryParse($raw,[ref]$value) -or $value -lt 20000 -or $value -gt 65535){throw "Invalid rehearsal port for $Name"}
    if(@(3210,3220,8080,8081,8191,9696,15432,16379,18096,25601) -contains $value){throw "Rehearsal port for $Name must not use a live port"}
    return $value
}

function Assert-RecoveryRehearsalUnsupported {
    param(
        [Parameter(Mandatory=$true)][string]$Script,
        [Parameter(Mandatory=$true)][string]$Reason
    )
    if(Test-RecoveryRehearsalMode){
        throw "$Script does not support rehearsal mode: $Reason"
    }
}

function ConvertFrom-RecoveryPidText {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if($null -eq $Text){return $null}
    $trimmed=$Text.Trim()
    if($trimmed -notmatch '^[1-9][0-9]{0,9}$'){return $null}
    $value=0
    if(![int]::TryParse($trimmed,[ref]$value)){return $null}
    if($value -lt 1){return $null}
    return $value
}

function Read-RecoveryPidFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    if(!(Test-Path -LiteralPath $Path -PathType Leaf)){
        return [pscustomobject]@{ Exists=$false; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$null }
    }
    $lastWrite=$null
    try{
        $item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop
        if($null -ne $item){$lastWrite=$item.LastWriteTimeUtc}
        $text=[IO.File]::ReadAllText($Path)
    }catch{
        return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$lastWrite }
    }
    $lines=@($text -split "\r?\n")
    $processId=ConvertFrom-RecoveryPidText ([string]$lines[0])
    if($null -eq $processId){
        return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$lastWrite }
    }
    $startIdentity=$null
    if($lines.Count -ge 2){
        $candidate=([string]$lines[1]).Trim()
        if($candidate.Length -gt 0){
            if($candidate.Length -gt 100 -or $candidate -notmatch '^\d{4}-\d{2}-\d{2}T'){
                return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$lastWrite }
            }
            $startIdentity=$candidate
        }
    }
    for($index=2;$index -lt $lines.Count;$index++){
        if(-not [string]::IsNullOrWhiteSpace([string]$lines[$index])){
            return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null; StartIdentity=$null; LastWriteTimeUtc=$lastWrite }
        }
    }
    return [pscustomobject]@{ Exists=$true; Valid=$true; Value=[int]$processId; StartIdentity=$startIdentity; LastWriteTimeUtc=$lastWrite }
}

function Write-RecoveryPidFile {
    param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId,[AllowNull()][AllowEmptyString()][string]$StartIdentity='')
    $directory=[IO.Path]::GetDirectoryName($Path)
    if([string]::IsNullOrEmpty($directory)){$directory='.'}
    if(!(Test-Path -LiteralPath $directory -PathType Container)){
        throw "PID directory missing for $Path"
    }
    $temp=Join-Path $directory ('.'+[IO.Path]::GetFileName($Path)+'.'+[guid]::NewGuid().ToString('N')+'.tmp')
    try{
        $content=([string]$ProcessId)+[Environment]::NewLine
        if(-not [string]::IsNullOrWhiteSpace($StartIdentity)){$content+=$StartIdentity.Trim()+[Environment]::NewLine}
        [IO.File]::WriteAllText($temp,$content,[Text.Encoding]::ASCII)
        if(Test-Path -LiteralPath $Path){
            try{[IO.File]::Replace($temp,$Path,$null)}catch{
                [IO.File]::Copy($temp,$Path,$true)
                Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue
            }
        }else{
            [IO.File]::Move($temp,$Path)
        }
    }finally{
        if(Test-Path -LiteralPath $temp){Remove-Item -LiteralPath $temp -Force -ErrorAction SilentlyContinue}
    }
}

function Remove-RecoveryPidFileIfMatch {
    param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
    $info=Read-RecoveryPidFile -Path $Path
    if($info.Exists -and $info.Valid -and $info.Value -eq $ProcessId){
        Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
    }
}

function Get-RecoveryCanonicalPath {
    param([Parameter(Mandatory=$true)][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){throw 'Path is required'}
    $full=[IO.Path]::GetFullPath($Path)
    if($env:OS -ne 'Windows_NT'){return $full.TrimEnd([char[]]@('\','/'))}
    if(-not ('MediaManagerRecoveryNativePath' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class MediaManagerRecoveryNativePath {
    [StructLayout(LayoutKind.Sequential)]
    public struct BY_HANDLE_FILE_INFORMATION {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastAccessTime;
        public System.Runtime.InteropServices.ComTypes.FILETIME LastWriteTime;
        public uint VolumeSerialNumber;
        public uint FileSizeHigh;
        public uint FileSizeLow;
        public uint NumberOfLinks;
        public uint FileIndexHigh;
        public uint FileIndexLow;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern SafeFileHandle CreateFileW(string name,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle,StringBuilder path,uint capacity,uint flags);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool GetFileInformationByHandle(SafeFileHandle handle,out BY_HANDLE_FILE_INFORMATION info);
    static SafeFileHandle Open(string path){
        SafeFileHandle handle=CreateFileW(path,0,7,IntPtr.Zero,3,0x02000000,IntPtr.Zero);
        if(handle.IsInvalid){throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
        return handle;
    }
    public static string Canonical(string path){
        using(SafeFileHandle handle=Open(path)){
            StringBuilder buffer=new StringBuilder(512);
            uint length=GetFinalPathNameByHandleW(handle,buffer,(uint)buffer.Capacity,0);
            if(length==0){throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
            if(length>=buffer.Capacity){
                buffer=new StringBuilder((int)length+1);
                length=GetFinalPathNameByHandleW(handle,buffer,(uint)buffer.Capacity,0);
                if(length==0){throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
            }
            string text=buffer.ToString();
            if(text.StartsWith(@"\\?\UNC\",StringComparison.OrdinalIgnoreCase)){return @"\\"+text.Substring(8);}
            if(text.StartsWith(@"\\?\",StringComparison.Ordinal)){return text.Substring(4);}
            return text;
        }
    }
    public static string Identity(string path){
        using(SafeFileHandle handle=Open(path)){
            BY_HANDLE_FILE_INFORMATION info;
            if(!GetFileInformationByHandle(handle,out info)){throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());}
            return info.VolumeSerialNumber.ToString("x8")+":"+info.FileIndexHigh.ToString("x8")+info.FileIndexLow.ToString("x8");
        }
    }
}
'@
    }
    $canonical=[MediaManagerRecoveryNativePath]::Canonical($full)
    $root=[IO.Path]::GetPathRoot($canonical)
    if([string]::IsNullOrEmpty($root)){return $canonical}
    if($canonical.Length -gt $root.Length){$canonical=$canonical.TrimEnd([char[]]@('\','/'))}
    return $canonical
}

function Get-RecoveryCanonicalPathOrFull {
    param([AllowNull()][AllowEmptyString()][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){return ''}
    $full=[IO.Path]::GetFullPath($Path)
    $root=[IO.Path]::GetPathRoot($full)
    if($full.Length -gt $root.Length){$full=$full.TrimEnd([char[]]@('\','/'))}
    try{return (Get-RecoveryCanonicalPath -Path $full)}catch{return $full}
}

function Get-RecoveryFileIdentity {
    param([Parameter(Mandatory=$true)][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){throw 'Path is required'}
    if($env:OS -ne 'Windows_NT'){
        $sha=[Security.Cryptography.SHA256]::Create()
        try{
            $bytes=[Text.Encoding]::UTF8.GetBytes([IO.Path]::GetFullPath($Path))
            return ([BitConverter]::ToString($sha.ComputeHash($bytes))).Replace('-','').ToLowerInvariant()
        }finally{$sha.Dispose()}
    }
    $full=[IO.Path]::GetFullPath($Path)
    if(-not [IO.File]::Exists($full) -and -not [IO.Directory]::Exists($full)){throw "Path unavailable: $Path"}
    if(-not ('MediaManagerRecoveryNativePath' -as [type])){
        $null=Get-RecoveryCanonicalPath -Path $full
    }
    return [string]([MediaManagerRecoveryNativePath]::Identity($full))
}

function Get-RecoveryItemLinkType {
    param($Item)
    if($null -eq $Item){return ''}
    $property=$Item.PSObject.Properties['LinkType']
    if($null -eq $property){return ''}
    return [string]$property.Value
}

function Test-RecoveryReparseItem {
    param($Item)
    if($null -eq $Item){return $false}
    return (((([int]$Item.Attributes) -band ([int][IO.FileAttributes]::ReparsePoint))) -ne 0)
}

function Get-RecoveryResourceRoot {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot)
    $canonicalRoot=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $parent=[IO.Path]::GetDirectoryName($canonicalRoot)
    if(-not [string]::IsNullOrEmpty($parent)){
        $parentLeaf=[IO.Path]::GetFileName($parent)
        $grandparent=[IO.Path]::GetDirectoryName($parent)
        if($parentLeaf -ieq '.data' -and -not [string]::IsNullOrEmpty($grandparent)){return $grandparent}
    }
    return $canonicalRoot
}

function Get-RecoveryVerifiedRuntimeRoot {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $runtimePath=Join-Path $root '.runtime'
    $item=$null
    try{$item=Get-Item -LiteralPath $runtimePath -Force -ErrorAction Stop}catch{
        return (Get-RecoveryCanonicalPathOrFull $runtimePath)
    }
    if($null -eq $item){return (Get-RecoveryCanonicalPathOrFull $runtimePath)}
    $linkType=Get-RecoveryItemLinkType $item
    $reparse=Test-RecoveryReparseItem $item
    if($reparse -or -not [string]::IsNullOrEmpty($linkType)){
        if($linkType -ine 'Junction' -or -not $item.PSIsContainer){
            throw 'Deployment .runtime link is not a verified shared repository runtime'
        }
        $resourceRoot=Get-RecoveryResourceRoot -RepositoryRoot $root
        if(Test-RecoveryPathEqual $resourceRoot $root){
            throw 'Deployment .runtime link is not a verified shared repository runtime'
        }
        $expected=Join-Path $resourceRoot '.runtime'
        try{
            $expectedItem=Get-Item -LiteralPath $expected -Force -ErrorAction Stop
            if($null -eq $expectedItem -or -not $expectedItem.PSIsContainer){throw 'missing'}
            if((Test-RecoveryReparseItem $expectedItem) -or -not [string]::IsNullOrEmpty((Get-RecoveryItemLinkType $expectedItem))){throw 'link'}
            $actualCanonical=Get-RecoveryCanonicalPath -Path $runtimePath
            $expectedCanonical=Get-RecoveryCanonicalPath -Path $expected
            if(-not (Test-RecoveryPathEqual $actualCanonical $expectedCanonical)){throw 'mismatch'}
            return $actualCanonical
        }catch{
            throw 'Deployment .runtime link is not a verified shared repository runtime'
        }
    }
    if(-not $item.PSIsContainer){throw 'Deployment .runtime path is not a directory'}
    return (Get-RecoveryCanonicalPath -Path $runtimePath)
}

function Get-RecoveryVerifiedRuntimeChildPath {
    param(
        [Parameter(Mandatory=$true)][string]$RuntimeRoot,
        [Parameter(Mandatory=$true)][string]$RelativePath
    )
    if([string]::IsNullOrWhiteSpace($RelativePath)){throw 'Runtime relative path is required'}
    $runtime=Get-RecoveryCanonicalPath -Path $RuntimeRoot
    $current=$runtime
    foreach($segment in $RelativePath.Replace('\','/').Split('/')){
        if($segment.Length -eq 0 -or $segment -eq '.' -or $segment -eq '..'){throw "Unsafe runtime path: $RelativePath"}
        $current=Join-Path $current $segment
        if(Test-Path -LiteralPath $current){
            $item=$null
            try{$item=Get-Item -LiteralPath $current -Force -ErrorAction Stop}catch{throw "Runtime path unavailable or unsafe: $RelativePath"}
            if($null -eq $item -or (Test-RecoveryReparseItem $item) -or -not [string]::IsNullOrEmpty((Get-RecoveryItemLinkType $item))){
                throw "Runtime path contains an untrusted link: $RelativePath"
            }
            if($item.PSIsContainer){$current=Get-RecoveryCanonicalPath -Path $current}
        }
    }
    return $current
}

function Get-RecoveryDeploymentManifestKey {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $canonical=Get-RecoveryCanonicalPathOrFull $DeploymentRoot
    if($env:OS -eq 'Windows_NT'){$canonical=$canonical.ToLowerInvariant()}
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$digest=$sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))}finally{$sha.Dispose()}
    return (([BitConverter]::ToString($digest)).Replace('-','').Substring(0,16).ToLowerInvariant())
}

function Get-RecoveryDeploymentManifestFile {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $root=(Get-RecoveryCanonicalPathOrFull $DeploymentRoot).TrimEnd([char[]]@('\','/'))
    $runtime=Join-Path $root '.runtime'
    return (Join-Path $runtime ('service-supervision.deployment.'+(Get-RecoveryDeploymentManifestKey -DeploymentRoot $root)+'.json'))
}

function Resolve-RecoveryPinnedSnapshotRoot {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{}
    )
    $requested=Get-RecoveryCanonicalPathOrFull $RepositoryRoot
    if(-not (Test-Path -LiteralPath $requested -PathType Container)){return $requested}
    $resourceRoot=Get-RecoveryResourceRoot -RepositoryRoot $requested
    if(-not (Get-Command Assert-ServiceSupervisionDeployment -ErrorAction SilentlyContinue)){
        $supervisorScript=Join-Path $PSScriptRoot 'service-supervisor.ps1'
        if(Test-Path -LiteralPath $supervisorScript -PathType Leaf){. $supervisorScript}
    }
    if(-not (Get-Command Assert-ServiceSupervisionDeployment -ErrorAction SilentlyContinue)){
        return $requested
    }
    $validateCandidate={
        param($candidateRoot)
        try{
            $resolved=Get-RecoveryCanonicalPath -Path $candidateRoot
            $null=Assert-ServiceSupervisionDeployment -DeploymentRoot $resolved -Adapters $Adapters
            return $resolved
        }catch{return $null}
    }
    $requestedParent=Split-Path -Parent $requested
    $requestedLeaf=Split-Path -Leaf $requested
    if((Split-Path -Leaf $requestedParent) -ieq '.data' -and $requestedLeaf -match '^deploy-'){
        $manifestFile=Get-RecoveryDeploymentManifestFile -DeploymentRoot $requested
        if(Test-Path -LiteralPath $manifestFile -PathType Leaf){
            $validated=& $validateCandidate $requested
            if($null -eq $validated){throw "Pinned deployment manifest is invalid for snapshot root: $requested"}
            return $validated
        }
        throw "Deployment manifest missing for snapshot root: $requested; run scripts\service-supervisor.ps1 -PinDeployment -DeploymentRoot `"$requested`" first"
    }
    $validCandidates=@()
    $rejectedSnapshots=0
    $runtimeRoot=$null
    try{$runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $resourceRoot}catch{$runtimeRoot=$null}
    if($null -ne $runtimeRoot -and (Test-Path -LiteralPath $runtimeRoot -PathType Container)){
        $manifestFiles=@(Get-ChildItem -LiteralPath $runtimeRoot -Filter 'service-supervision.deployment.*.json' -File -Force -ErrorAction SilentlyContinue)
        foreach($manifestFile in $manifestFiles){
            $raw=$null
            try{$raw=[IO.File]::ReadAllText($manifestFile.FullName)}catch{continue}
            $parsed=$null
            try{$parsed=ConvertFrom-Json -InputObject $raw -ErrorAction Stop}catch{continue}
            if($null -eq $parsed){continue}
            if([string](Get-RecoveryField $parsed 'schema') -cne 'media-manager-service-supervision-deployment-v1'){continue}
            $candidateRaw=[string](Get-RecoveryField $parsed 'deploymentRoot')
            if([string]::IsNullOrWhiteSpace($candidateRaw)){continue}
            try{$candidateCanonical=Get-RecoveryCanonicalPath -Path $candidateRaw}catch{continue}
            $isSnapshot=$false
            $isRoot=$false
            if(Test-RecoveryPathEqual $candidateCanonical $resourceRoot){$isRoot=$true}
            elseif($candidateCanonical.StartsWith(($resourceRoot+[IO.Path]::DirectorySeparatorChar),[StringComparison]::OrdinalIgnoreCase) -or $candidateCanonical.StartsWith(($resourceRoot+'/'),[StringComparison]::OrdinalIgnoreCase)){
                $relative=$candidateCanonical.Substring($resourceRoot.Length).TrimStart([char[]]@('\','/'))
                $segments=$relative.Replace('\','/').Split('/')
                if($segments.Length -eq 2 -and $segments[0] -ieq '.data' -and $segments[1] -match '^deploy-'){$isSnapshot=$true}
            }
            if(-not ($isSnapshot -or $isRoot)){continue}
            $validated=& $validateCandidate $candidateCanonical
            if($null -eq $validated){
                if($isSnapshot){$rejectedSnapshots++}
                continue
            }
            $pinnedAt=[int64]0
            $pinnedRaw=Get-RecoveryField $parsed 'pinnedAtEpochSeconds'
            if($null -ne $pinnedRaw){try{$pinnedAt=[int64]$pinnedRaw}catch{$pinnedAt=0}}
            $validCandidates+=[pscustomobject]@{ Root=$validated; IsSnapshot=$isSnapshot; PinnedAt=$pinnedAt }
        }
    }
    $snapshots=@($validCandidates | Where-Object { $_.IsSnapshot })
    if($snapshots.Count -gt 0){
        $chosen=$snapshots | Sort-Object @{Expression={[int64]$_.PinnedAt};Descending=$true},@{Expression={[string]$_.Root};Descending=$false} | Select-Object -First 1
        return [string]$chosen.Root
    }
    if($rejectedSnapshots -gt 0){throw "Pinned snapshot root is not verified; re-pin or repair the snapshot before startup"}
    $rootCandidate=@($validCandidates | Where-Object { -not $_.IsSnapshot }) | Select-Object -First 1
    if($null -ne $rootCandidate){return [string]$rootCandidate.Root}
    return $requested
}

function Test-RecoveryPathEqual {
    param([AllowNull()][AllowEmptyString()][string]$Actual,[AllowNull()][AllowEmptyString()][string]$Expected)
    if([string]::IsNullOrWhiteSpace($Actual) -or [string]::IsNullOrWhiteSpace($Expected)){return $false}
    $separator=[IO.Path]::DirectorySeparatorChar
    $alternate=[IO.Path]::AltDirectorySeparatorChar
    $left=$Actual.Trim().Replace($alternate,$separator)
    $right=$Expected.Trim().Replace($alternate,$separator)
    while($left.Length -gt 1 -and $left.EndsWith([string]$separator)){$left=$left.Substring(0,$left.Length-1)}
    while($right.Length -gt 1 -and $right.EndsWith([string]$separator)){$right=$right.Substring(0,$right.Length-1)}
    if($env:OS -eq 'Windows_NT'){
        return [string]::Equals($left,$right,[StringComparison]::OrdinalIgnoreCase)
    }
    return [string]::Equals($left,$right,[StringComparison]::Ordinal)
}

function Test-RecoveryUserIdEqual {
    param([AllowNull()][AllowEmptyString()][string]$Actual,[AllowNull()][AllowEmptyString()][string]$Expected)
    if([string]::IsNullOrWhiteSpace($Actual) -or [string]::IsNullOrWhiteSpace($Expected)){return $false}
    $left=$Actual.Trim()
    $right=$Expected.Trim()
    if([string]::Equals($left,$right,[StringComparison]::OrdinalIgnoreCase)){return $true}
    $leftSlash=$left.LastIndexOf('\')
    $rightSlash=$right.LastIndexOf('\')
    if($leftSlash -ge 0 -and $rightSlash -ge 0){return $false}
    $leftLeaf=if($leftSlash -ge 0){$left.Substring($leftSlash+1)}else{$left}
    $rightLeaf=if($rightSlash -ge 0){$right.Substring($rightSlash+1)}else{$right}
    return [string]::Equals($leftLeaf,$rightLeaf,[StringComparison]::OrdinalIgnoreCase)
}

function Test-RecoveryScriptInvocation {
    param([AllowNull()][AllowEmptyString()][string]$Arguments,[Parameter(Mandatory=$true)][string]$ScriptPath)
    if([string]::IsNullOrWhiteSpace($Arguments)){return $false}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $Arguments)
    $fileIndex=-1
    for($index=0;$index -lt $tokens.Count;$index++){
        $token=[string]$tokens[$index]
        if($token -ieq '-Command' -or $token -ieq '-EncodedCommand' -or $token -ieq '-c'){return $false}
        if($token -ieq '-File'){
            if($fileIndex -ge 0){return $false}
            $fileIndex=$index
        }
    }
    if($fileIndex -lt 0 -or ($fileIndex+1) -ge $tokens.Count){return $false}
    return (Test-RecoveryPathEqual ([string]$tokens[$fileIndex+1]) $ScriptPath)
}

function Get-RecoveryCommandLineTokens {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    $tokens=@()
    if([string]::IsNullOrWhiteSpace($Text)){return $tokens}
    $current=New-Object System.Text.StringBuilder
    $inQuotes=$false
    $backslashes=0
    for($index=0;$index -lt $Text.Length;$index++){
        $character=$Text[$index]
        if($character -eq '\'){
            $backslashes++
            [void]$current.Append($character)
            continue
        }
        if($character -eq '"'){
            if($backslashes -gt 0){
                $backslashes=0
            }else{
                $inQuotes=-not $inQuotes
                continue
            }
        }
        $backslashes=0
        if([char]::IsWhiteSpace($character) -and -not $inQuotes){
            if($current.Length -gt 0){
                $tokens+=$current.ToString().Trim('"')
                [void]$current.Clear()
            }
            continue
        }
        [void]$current.Append($character)
    }
    if($current.Length -gt 0){$tokens+=$current.ToString().Trim('"')}
    return $tokens
}

function Get-RecoveryResourceRootOrFull {
    param([Parameter(Mandatory=$true)][string]$Path)
    $canonical=Get-RecoveryCanonicalPathOrFull $Path
    $parent=[IO.Path]::GetDirectoryName($canonical)
    if(-not [string]::IsNullOrEmpty($parent)){
        $parentLeaf=[IO.Path]::GetFileName($parent)
        $grandparent=[IO.Path]::GetDirectoryName($parent)
        if($parentLeaf -ieq '.data' -and -not [string]::IsNullOrEmpty($grandparent)){return $grandparent}
    }
    return $canonical
}

function Get-RecoveryDeploymentRootFromEntryPath {
    param([AllowNull()][AllowEmptyString()][string]$EntryPath)
    if([string]::IsNullOrWhiteSpace($EntryPath)){return $null}
    if(-not (Test-RecoveryPathRooted $EntryPath)){return $null}
    try{
        $full=[IO.Path]::GetFullPath($EntryPath)
        for($index=0;$index -lt 4;$index++){
            $parent=[IO.Path]::GetDirectoryName($full)
            if([string]::IsNullOrEmpty($parent)){return $null}
            $full=$parent
        }
        return (Get-RecoveryCanonicalPathOrFull $full)
    }catch{return $null}
}

function Get-RecoveryCommandLineDeploymentInfo {
    param([AllowNull()][AllowEmptyString()][string]$CommandLine,[Parameter(Mandatory=$true)][string]$Role,[Parameter(Mandatory=$true)][string]$EntryPath)
    $info=[pscustomobject]@{ HasRole=$false; HasAnyEntry=$false; HasOwnEntry=$false; EntryPath=$null; EnvFile=$null; Root=$null }
    if([string]::IsNullOrWhiteSpace($CommandLine)){return $info}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $CommandLine)
    for($index=0;$index -lt $tokens.Count;$index++){
        $value=[string]$tokens[$index]
        if($value -ieq $Role){$info.HasRole=$true}
        if($value -ieq '--env-file' -or $value -ieq '--env-file-if-exists'){
            if(($index+1) -lt $tokens.Count){$info.EnvFile=[string]$tokens[$index+1]; $index++}
            continue
        }
        if($value -match '^--env-file(?:-if-exists)?=(.+)$'){$info.EnvFile=$Matches[1]; continue}
        if(Test-RecoveryPathEqual $value $EntryPath){$info.HasOwnEntry=$true;$info.HasAnyEntry=$true;$info.EntryPath=$value;continue}
        $normalized=$value.Replace('\','/')
        if($normalized -match '(^|/)dist/apps/manager/main\.js$'){$info.HasAnyEntry=$true; if($null -eq $info.EntryPath){$info.EntryPath=$value}}
    }
    if($null -ne $info.EntryPath){$info.Root=Get-RecoveryDeploymentRootFromEntryPath -EntryPath $info.EntryPath}
    if([string]::IsNullOrWhiteSpace([string]$info.Root) -and -not [string]::IsNullOrWhiteSpace([string]$info.EnvFile) -and (Test-RecoveryPathRooted ([string]$info.EnvFile))){
        $parent=[IO.Path]::GetDirectoryName([IO.Path]::GetFullPath([string]$info.EnvFile))
        if(-not [string]::IsNullOrWhiteSpace($parent)){$info.Root=Get-RecoveryCanonicalPathOrFull $parent}
    }
    return $info
}

function Test-RecoveryForeignWorkerDataIsolation {
    param(
        [Parameter(Mandatory=$true)][string]$CandidateRoot,
        [AllowNull()][AllowEmptyString()][string]$CandidateEnvFile=$null,
        [Parameter(Mandatory=$true)][string]$ExpectedRoot,
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [hashtable]$ExpectedEnvironment=$null,
        [hashtable]$ProcessEnvironment=$null,
        [int[]]$DataConnections=$null
    )
    $expectedEnvFile=Join-Path $ExpectedRoot '.env'
    if($null -eq $ExpectedEnvironment){
        $ExpectedEnvironment=@{
            PGPASSWORD=(Get-RecoveryDotEnvValue -Path $expectedEnvFile -Name 'PGPASSWORD')
            REDIS_PASSWORD=(Get-RecoveryDotEnvValue -Path $expectedEnvFile -Name 'REDIS_PASSWORD')
        }
    }
    if(-not [string]::IsNullOrWhiteSpace($CandidateEnvFile) -and (Test-Path -LiteralPath $CandidateEnvFile -PathType Leaf) -and (Test-Path -LiteralPath $expectedEnvFile -PathType Leaf)){
        try{
            if((Get-RecoveryFileIdentity -Path $CandidateEnvFile) -eq (Get-RecoveryFileIdentity -Path $expectedEnvFile)){
                return [pscustomobject]@{ Shares=$true; Reason='same .env file identity' }
            }
        }catch{}
    }
    if($null -eq $ProcessEnvironment){$ProcessEnvironment=Get-RecoveryProcessEnvironment -ProcessId $ProcessId}
    if($null -eq $ProcessEnvironment -or $ProcessEnvironment.Count -eq 0){
        return [pscustomobject]@{ Shares=$null; Reason='process environment unavailable' }
    }
    $expectedPgPort=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432
    $expectedRedisPort=Get-RecoveryRehearsalPort -Name 'REDIS_PORT' -Default 16379
    if($null -eq $DataConnections){$DataConnections=@(Get-RecoveryProcessDataConnections -ProcessId $ProcessId -Ports @($expectedPgPort,$expectedRedisPort))}
    if(@($DataConnections) -contains $expectedPgPort -or @($DataConnections) -contains $expectedRedisPort){
        return [pscustomobject]@{ Shares=$true; Reason='live connection to the database or queue port' }
    }
    $rehearsalMode=([string]$ProcessEnvironment['MM_REHEARSAL_MODE'] -eq '1' -and -not [string]::IsNullOrWhiteSpace([string]$ProcessEnvironment['MM_REHEARSAL_ROOT']))
    $pgPort=15432
    $redisPort=16379
    if($rehearsalMode){
        $parsed=0
        if([int]::TryParse([string]$ProcessEnvironment['MM_REHEARSAL_PG_PORT'],[ref]$parsed) -and $parsed -ge 1 -and $parsed -le 65535){$pgPort=$parsed}
        $parsed=0
        if([int]::TryParse([string]$ProcessEnvironment['MM_REHEARSAL_REDIS_PORT'],[ref]$parsed) -and $parsed -ge 1 -and $parsed -le 65535){$redisPort=$parsed}
    }
    if($pgPort -ne $expectedPgPort -and $redisPort -ne $expectedRedisPort){
        return [pscustomobject]@{ Shares=$false; Reason="ports isolate database ($pgPort vs $expectedPgPort) and queue ($redisPort vs $expectedRedisPort)" }
    }
    $expectedPg=[string]$ExpectedEnvironment['PGPASSWORD']
    $candidatePg=[string]$ProcessEnvironment['PGPASSWORD']
    $expectedRedis=[string]$ExpectedEnvironment['REDIS_PASSWORD']
    $candidateRedis=[string]$ProcessEnvironment['REDIS_PASSWORD']
    $dbShared=$false; $dbUncertain=$false; $queueShared=$false; $queueUncertain=$false
    if($pgPort -eq $expectedPgPort){
        if([string]::IsNullOrEmpty($expectedPg)){$dbUncertain=$true}
        elseif($candidatePg -ceq $expectedPg){$dbShared=$true}
    }
    if($redisPort -eq $expectedRedisPort){
        if([string]::IsNullOrEmpty($expectedRedis)){$queueUncertain=$true}
        elseif($candidateRedis -ceq $expectedRedis){$queueShared=$true}
    }
    if($dbShared -or $queueShared){
        $reason=@()
        if($dbShared){$reason+='same PostgreSQL credentials'}
        if($queueShared){$reason+='same Redis credentials'}
        return [pscustomobject]@{ Shares=$true; Reason=($reason -join ' and ') }
    }
    if($dbUncertain -or $queueUncertain){
        return [pscustomobject]@{ Shares=$null; Reason='expected database or queue credentials unavailable' }
    }
    return [pscustomobject]@{ Shares=$false; Reason='different database and queue credentials' }
}

function Get-RecoveryDeploymentRoleConflict {
    param(
        $Candidates,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [Parameter(Mandatory=$true)][string]$EntryPath,
        [Parameter(Mandatory=$true)][string]$Role,
        [Parameter(Mandatory=$true)][string]$LaunchArguments,
        [Parameter(Mandatory=$true)][string]$LegacyArguments,
        [string]$DeploymentRoot='',
        [string]$EnvFile='',
        [string]$StoppingDeploymentRoot='',
        [System.Collections.ArrayList]$Ignored=$null,
        [hashtable]$ExpectedEnvironment=$null
    )
    $expectedRoot=$null
    if(-not [string]::IsNullOrWhiteSpace($DeploymentRoot)){$expectedRoot=Get-RecoveryCanonicalPathOrFull $DeploymentRoot}
    if([string]::IsNullOrWhiteSpace($expectedRoot)){$expectedRoot=Get-RecoveryDeploymentRootFromEntryPath -EntryPath $EntryPath}
    if([string]::IsNullOrWhiteSpace($expectedRoot)){$expectedRoot=Get-RecoveryCanonicalPathOrFull (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $EntryPath))))}
    $expectedResourceRoot=Get-RecoveryResourceRootOrFull $expectedRoot
    $expectedEnvFile=$EnvFile
    if([string]::IsNullOrWhiteSpace($expectedEnvFile)){$expectedEnvFile=Join-Path $expectedRoot '.env'}
    if($null -eq $ExpectedEnvironment){
        $ExpectedEnvironment=@{
            PGPASSWORD=(Get-RecoveryDotEnvValue -Path $expectedEnvFile -Name 'PGPASSWORD')
            REDIS_PASSWORD=(Get-RecoveryDotEnvValue -Path $expectedEnvFile -Name 'REDIS_PASSWORD')
        }
    }
    $stoppingRoot=''
    if(-not [string]::IsNullOrWhiteSpace($StoppingDeploymentRoot)){$stoppingRoot=Get-RecoveryCanonicalPathOrFull $StoppingDeploymentRoot}
    foreach($candidate in @($Candidates | Where-Object { $null -ne $_ })){
        $commandLine=[string](Get-RecoveryField $candidate 'CommandLine')
        if([string]::IsNullOrWhiteSpace($commandLine)){continue}
        $candidateId=[int](Get-RecoveryField $candidate 'Id')
        $candidatePath=[string](Get-RecoveryField $candidate 'Path')
        if([string]::IsNullOrWhiteSpace($candidatePath)){$candidatePath=[string](Get-RecoveryField $candidate 'ExecutablePath')}
        $sameExecutable=(Test-RecoveryPathEqual $candidatePath $ExpectedPath)
        if(Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LegacyArguments){
            if(-not $sameExecutable){
                return [pscustomobject]@{ Code='DifferentExecutable'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs the deployment entry with a different executable; preserving it") }
            }
            return [pscustomobject]@{ Code='Legacy'; ProcessId=$candidateId; Role=$Role; Message=("legacy relative-entry process $candidateId cannot be proven for this deployment root; run -Transition during maintenance before resuming supervision") }
        }
        $info=Get-RecoveryCommandLineDeploymentInfo -CommandLine $commandLine -Role $Role -EntryPath $EntryPath
        if(-not ($info.HasRole -and $info.HasAnyEntry)){continue}
        $candidateRoot=[string]$info.Root
        if(-not [string]::IsNullOrWhiteSpace($stoppingRoot) -and -not [string]::IsNullOrWhiteSpace($candidateRoot) -and (Test-RecoveryPathEqual $candidateRoot $stoppingRoot)){
            if($null -ne $Ignored){[void]$Ignored.Add("process $candidateId belongs to stopping deployment root $stoppingRoot; cutover will stop it")}
            continue
        }
        if([string]::IsNullOrWhiteSpace($candidateRoot)){
            return [pscustomobject]@{ Code='ConflictingRoot'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs $Role with an unidentifiable deployment root; preserving it") }
        }
        $candidateResourceRoot=Get-RecoveryResourceRootOrFull $candidateRoot
        if(Test-RecoveryPathEqual $candidateResourceRoot $expectedResourceRoot){
            if(Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LaunchArguments){
                if(-not $sameExecutable){
                    return [pscustomobject]@{ Code='DifferentExecutable'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs the deployment entry with a different executable; preserving it") }
                }
                continue
            }
            if($info.HasOwnEntry){
                return [pscustomobject]@{ Code='Ambiguous'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId has ambiguous deployment arguments; preserving it") }
            }
            return [pscustomobject]@{ Code='ConflictingRoot'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs $Role for a conflicting deployment root or arguments; preserving it") }
        }
        if($Role -ne 'worker'){
            if($null -ne $Ignored){[void]$Ignored.Add("process $candidateId runs $Role from unrelated root $candidateRoot; preserving and ignoring it")}
            continue
        }
        $isolation=Test-RecoveryForeignWorkerDataIsolation -CandidateRoot $candidateRoot -CandidateEnvFile ([string]$info.EnvFile) -ExpectedRoot $expectedRoot -ProcessId $candidateId -ExpectedEnvironment $ExpectedEnvironment
        if($isolation.Shares -eq $false){
            if($null -ne $Ignored){[void]$Ignored.Add("process $candidateId runs worker from unrelated root $candidateRoot; proven isolated ($($isolation.Reason)); preserving and ignoring it")}
            continue
        }
        if($isolation.Shares -eq $true){
            return [pscustomobject]@{ Code='ConflictingRoot'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs worker for a conflicting deployment root or arguments: unrelated root $candidateRoot shares the live database or queue ($($isolation.Reason)); preserving it and refusing to start a duplicate worker") }
        }
        return [pscustomobject]@{ Code='ConflictingRoot'; ProcessId=$candidateId; Role=$Role; Message=("process $candidateId runs worker for a conflicting deployment root or arguments: unrelated root $candidateRoot database/queue use cannot be verified ($($isolation.Reason)); preserving it and refusing to start a duplicate worker") }
    }
    return $null
}

function Assert-RecoveryDeploymentRoleAvailable {
    param(
        $Candidates,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [Parameter(Mandatory=$true)][string]$EntryPath,
        [Parameter(Mandatory=$true)][string]$Role,
        [Parameter(Mandatory=$true)][string]$LaunchArguments,
        [Parameter(Mandatory=$true)][string]$LegacyArguments,
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [System.Collections.ArrayList]$Ignored=$null
    )
    $localIgnored=$Ignored
    if($null -eq $localIgnored){$localIgnored=New-Object System.Collections.ArrayList}
    $conflict=Get-RecoveryDeploymentRoleConflict -Candidates $Candidates -ExpectedPath $ExpectedPath -EntryPath $EntryPath -Role $Role -LaunchArguments $LaunchArguments -LegacyArguments $LegacyArguments -DeploymentRoot $DeploymentRoot -Ignored $localIgnored
    foreach($message in @($localIgnored)){Write-Warning ([string]$message)}
    if($null -eq $conflict){return}
    if($conflict.Code -eq 'Legacy'){
        throw ("Legacy relative-entry {0} process found ({1}); pause supervision and run scripts\service-supervisor.ps1 -DeploymentRoot `"{2}`" -Transition during maintenance before starting." -f $Role,$conflict.ProcessId,$DeploymentRoot)
    }
    if($conflict.Code -eq 'DifferentExecutable'){
        throw "Process $($conflict.ProcessId) runs the $Role deployment entry with a different executable; preserving it and refusing to start a duplicate."
    }
    if($conflict.Code -eq 'Ambiguous'){
        throw "Process $($conflict.ProcessId) has ambiguous $Role deployment arguments; preserving it and refusing to start a duplicate."
    }
    throw "Process $($conflict.ProcessId) runs $Role for a conflicting deployment root; preserving it and refusing to start a duplicate."
}

function Test-RecoveryResolvedPathEqual {
    param([AllowNull()][AllowEmptyString()][string]$Actual,[AllowNull()][AllowEmptyString()][string]$Expected)
    if([string]::IsNullOrWhiteSpace($Actual) -or [string]::IsNullOrWhiteSpace($Expected)){return $false}
    try{
        $left=Get-RecoveryCanonicalPath -Path $Actual.Trim()
        $right=Get-RecoveryCanonicalPath -Path $Expected.Trim()
        return (Test-RecoveryPathEqual $left $right)
    }catch{return $false}
}

function Test-RecoveryExecutablePathEqual {
    param([AllowNull()][AllowEmptyString()][string]$Actual,[AllowNull()][AllowEmptyString()][string]$Expected)
    if(Test-RecoveryPathEqual $Actual $Expected){return $true}
    return (Test-RecoveryResolvedPathEqual -Actual $Actual -Expected $Expected)
}

function Test-RecoveryPathRooted {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if([string]::IsNullOrWhiteSpace($Value)){return $false}
    try{return [IO.Path]::IsPathRooted($Value)}catch{return $false}
}

function Get-RecoveryRequiredPathTokenValue {
    param([AllowNull()][AllowEmptyString()][string]$Token)
    if([string]::IsNullOrWhiteSpace($Token)){return $null}
    if(Test-RecoveryPathRooted $Token){return $Token}
    return $null
}

function Test-RecoveryProcessPathTokenMatch {
    param([Parameter(Mandatory=$true)][string]$CommandLine,[Parameter(Mandatory=$true)][string]$Token)
    if([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($Token)){return $false}
    $expected=$null
    try{$expected=Get-RecoveryCanonicalPath -Path $Token}catch{return $false}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $CommandLine)
    foreach($raw in $tokens){
        $candidates=New-Object System.Collections.ArrayList
        $value=[string]$raw
        if(Test-RecoveryPathRooted $value){[void]$candidates.Add($value)}
        $separator=$value.IndexOf('=')
        if($separator -ge 0 -and ($separator+1) -lt $value.Length){
            $embedded=$value.Substring($separator+1)
            if(Test-RecoveryPathRooted $embedded){[void]$candidates.Add($embedded)}
        }
        foreach($candidate in $candidates){
            try{$resolved=Get-RecoveryCanonicalPath -Path ([string]$candidate)}catch{continue}
            if(Test-RecoveryPathEqual $resolved $expected){return $true}
        }
    }
    return $false
}

function Test-RecoveryProcessIdentity {
    param($Process,[AllowNull()][AllowEmptyString()][string]$ExpectedPath,[string[]]$RequiredTokens=@(),[scriptblock]$Matcher=$null)
    if($null -eq $Process){return $false}
    $actualPath=Get-RecoveryField $Process 'Path'
    if([string]::IsNullOrWhiteSpace([string]$actualPath)){ $actualPath=Get-RecoveryField $Process 'ExecutablePath' }
    if(!(Test-RecoveryExecutablePathEqual ([string]$actualPath) $ExpectedPath)){return $false}
    $commandLine=Get-RecoveryField $Process 'CommandLine'
    if($null -ne $RequiredTokens -and $RequiredTokens.Count -gt 0){
        if([string]::IsNullOrWhiteSpace([string]$commandLine)){return $false}
        foreach($token in $RequiredTokens){
            if([string]::IsNullOrEmpty($token)){return $false}
            $pathToken=Get-RecoveryRequiredPathTokenValue -Token ([string]$token)
            if($null -ne $pathToken){
                if(-not (Test-RecoveryProcessPathTokenMatch -CommandLine ([string]$commandLine) -Token ([string]$pathToken))){return $false}
                continue
            }
            if(([string]$commandLine).IndexOf($token,[StringComparison]::OrdinalIgnoreCase) -lt 0){return $false}
        }
    }
    if($null -ne $Matcher){
        try{
            if(-not (& $Matcher $Process)){return $false}
        }catch{return $false}
    }
    return $true
}

function Get-RecoveryMatchingProcesses {
    param($Candidates,[Parameter(Mandatory=$true)][string]$ExpectedPath,[string[]]$RequiredTokens=@(),[scriptblock]$Matcher=$null)
    $matches=@()
    foreach($candidate in @($Candidates | Where-Object { $null -ne $_ })){
        if(Test-RecoveryProcessIdentity -Process $candidate -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher){
            $matches+=$candidate
        }
    }
    return $matches
}

function Test-RecoveryFixedListenerAddress {
    param([AllowNull()][AllowEmptyString()][string]$Address)
    if([string]::IsNullOrWhiteSpace($Address)){return $false}
    $trimmed=$Address.Trim()
    if($trimmed -eq '::1'){return $true}
    $parts=$trimmed.Split('.')
    if($parts.Length -ne 4){return $false}
    $octets=@()
    foreach($part in $parts){
        if($part -notmatch '^(0|[1-9][0-9]{0,2})$'){return $false}
        $value=[int]$part
        if($value -gt 255){return $false}
        $octets+=$value
    }
    if($octets[0] -eq 127 -and $octets[1] -eq 0 -and $octets[2] -eq 0 -and $octets[3] -eq 1){return $true}
    if($octets[0] -eq 10){return $true}
    if($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31){return $true}
    if($octets[0] -eq 192 -and $octets[1] -eq 168){return $true}
    return $false
}

function Resolve-RecoveryAllowedListenerAddresses {
    param([string[]]$AllowedListenerAddresses=@('127.0.0.1','::1'))
    $allowed=@()
    foreach($address in @($AllowedListenerAddresses | Where-Object { $null -ne $_ })){
        $trimmed=([string]$address).Trim()
        if($trimmed.Length -eq 0){throw 'Allowed listener address cannot be empty'}
        if(!(Test-RecoveryFixedListenerAddress -Address $trimmed)){
            throw "Allowed listener address '$address' must be a fixed loopback or private address"
        }
        if($allowed -notcontains $trimmed){$allowed+=$trimmed}
    }
    if($allowed.Count -eq 0){throw 'At least one allowed listener address is required'}
    return $allowed
}

function Get-RecoveryListenerStatus {
    param($Listeners,[string[]]$AllowedAddresses=@('127.0.0.1','::1'))
    $list=@($Listeners | Where-Object { $null -ne $_ })
    $owners=@()
    $allowed=@($AllowedAddresses | Where-Object { $null -ne $_ } | ForEach-Object { ([string]$_).Trim() })
    $validLoopback=($list.Count -gt 0 -and $allowed.Count -gt 0)
    foreach($item in $list){
        $address=[string](Get-RecoveryField $item 'LocalAddress')
        if($allowed -notcontains $address){$validLoopback=$false}
        $ownerRaw=Get-RecoveryField $item 'OwningProcess'
        if($null -ne $ownerRaw){$owners+=[int]$ownerRaw}
    }
    $uniqueOwners=@($owners | Sort-Object -Unique)
    return [pscustomobject]@{
        Present=($list.Count -gt 0)
        ValidLoopback=$validLoopback
        OwnerIds=@($uniqueOwners)
        ListenerCount=$list.Count
    }
}

function Get-RecoveryNativeListeners {
    param([int]$Port)
    @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Get-RecoveryNativeProcessInfo {
    param([int]$ProcessId)
    try{$item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$ProcessId) -ErrorAction Stop}catch{return $null}
    if($null -eq $item){return $null}
    $path=$item.ExecutablePath
    if([string]::IsNullOrWhiteSpace([string]$path)){
        try{$path=(Get-Process -Id ([int]$ProcessId) -ErrorAction Stop).Path}catch{$path=$null}
    }
    return [pscustomobject]@{ Id=[int]$item.ProcessId; Path=$path; CommandLine=$item.CommandLine }
}

function Get-RecoveryNativeCandidateProcesses {
    param([Parameter(Mandatory=$true)][string]$ExpectedPath)
    $leaf=[IO.Path]::GetFileName($ExpectedPath)
    if([string]::IsNullOrWhiteSpace($leaf)){return @()}
    $escaped=$leaf.Replace("'","''")
    try{$items=@(Get-CimInstance Win32_Process -Filter ("Name='"+$escaped+"'") -ErrorAction Stop)}catch{return @()}
    $result=@()
    foreach($item in $items){
        $result+=[pscustomobject]@{ Id=[int]$item.ProcessId; Path=$item.ExecutablePath; CommandLine=$item.CommandLine }
    }
    return $result
}

function Stop-RecoveryNativeProcess {
    param([int]$ProcessId)
    Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue
}

function Get-RecoveryProcessEnvironment {
    param([Parameter(Mandatory=$true)][int]$ProcessId)
    if($env:OS -ne 'Windows_NT'){return $null}
    if(-not ('MediaManagerRecoveryProcessEnvironment' -as [type])){
        Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class MediaManagerRecoveryProcessEnvironment {
    [StructLayout(LayoutKind.Sequential)]
    struct PROCESS_BASIC_INFORMATION {
        public IntPtr ExitStatus;
        public IntPtr PebBaseAddress;
        public IntPtr AffinityMask;
        public IntPtr BasePriority;
        public IntPtr UniqueProcessId;
        public IntPtr InheritedFromUniqueProcessId;
    }
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool ReadProcessMemory(IntPtr process, IntPtr address, byte[] buffer, IntPtr size, out IntPtr read);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("ntdll.dll")]
    static extern int NtQueryInformationProcess(IntPtr process, int infoClass, out PROCESS_BASIC_INFORMATION info, int length, out int returnLength);
    static byte[] ReadBytes(IntPtr process, IntPtr address, int size) {
        byte[] buffer = new byte[size];
        IntPtr read;
        if(!ReadProcessMemory(process, address, buffer, (IntPtr)size, out read) || read.ToInt64() != size) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        return buffer;
    }
    static IntPtr ReadPointer(IntPtr process, IntPtr address) {
        byte[] buffer = ReadBytes(process, address, IntPtr.Size);
        if(IntPtr.Size == 8) return (IntPtr)BitConverter.ToInt64(buffer, 0);
        return (IntPtr)BitConverter.ToInt32(buffer, 0);
    }
    static long ReadSize(IntPtr process, IntPtr address) {
        byte[] buffer = ReadBytes(process, address, IntPtr.Size);
        if(IntPtr.Size == 8) return BitConverter.ToInt64(buffer, 0);
        return (long)BitConverter.ToUInt32(buffer, 0);
    }
    public static string[] Read(int pid) {
        IntPtr handle = OpenProcess(0x0410, false, pid);
        if(handle == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        try {
            PROCESS_BASIC_INFORMATION pbi;
            int returnLength;
            int status = NtQueryInformationProcess(handle, 0, out pbi, Marshal.SizeOf(typeof(PROCESS_BASIC_INFORMATION)), out returnLength);
            if(status != 0) throw new System.ComponentModel.Win32Exception(status);
            if(pbi.PebBaseAddress == IntPtr.Zero) throw new InvalidOperationException("PEB unavailable");
            int processParametersOffset = IntPtr.Size == 8 ? 0x20 : 0x10;
            IntPtr processParameters = ReadPointer(handle, IntPtr.Add(pbi.PebBaseAddress, processParametersOffset));
            if(processParameters == IntPtr.Zero) throw new InvalidOperationException("Process parameters unavailable");
            int environmentOffset = IntPtr.Size == 8 ? 0x80 : 0x48;
            int environmentSizeOffset = IntPtr.Size == 8 ? 0x3F0 : 0x290;
            IntPtr environment = ReadPointer(handle, IntPtr.Add(processParameters, environmentOffset));
            if(environment == IntPtr.Zero) throw new InvalidOperationException("Environment unavailable");
            long size = ReadSize(handle, IntPtr.Add(processParameters, environmentSizeOffset));
            if(size < 2 || size > 1048576) size = 32768;
            byte[] buffer = ReadBytes(handle, environment, (int)size);
            string text = Encoding.Unicode.GetString(buffer);
            return text.Split(new char[] { '\0' }, StringSplitOptions.RemoveEmptyEntries);
        } finally { CloseHandle(handle); }
    }
}
'@
    }
    try{
        $entries=[MediaManagerRecoveryProcessEnvironment]::Read($ProcessId)
        $map=@{}
        foreach($entry in @($entries)){
            $text=[string]$entry
            $index=$text.IndexOf('=')
            if($index -le 0){continue}
            $name=$text.Substring(0,$index)
            if($name.StartsWith('=')){continue}
            $map[$name]=$text.Substring($index+1)
        }
        return $map
    }catch{return $null}
}

function Get-RecoveryProcessDataConnections {
    param([Parameter(Mandatory=$true)][int]$ProcessId,[int[]]$Ports=@(15432,16379))
    if($env:OS -ne 'Windows_NT'){return @()}
    try{
        $connections=@(Get-NetTCPConnection -OwningProcess $ProcessId -ErrorAction SilentlyContinue | Where-Object { $_.State -eq 'Established' -or $_.State -eq 'Listen' })
        $result=@()
        foreach($connection in $connections){
            foreach($port in $Ports){
                if([int]$connection.RemotePort -eq [int]$port -or [int]$connection.LocalPort -eq [int]$port){$result+=[int]$port}
            }
        }
        return @($result | Sort-Object -Unique)
    }catch{return @()}
}

function Invoke-RecoverySleep {
    param([int]$Milliseconds)
    if($Milliseconds -gt 0){Start-Sleep -Milliseconds $Milliseconds}
}

function Get-RecoveryAdapter {
    param([hashtable]$Adapters,[string]$Name,[scriptblock]$Default)
    if($null -ne $Adapters -and $Adapters.ContainsKey($Name)){return $Adapters[$Name]}
    return $Default
}

function Wait-RecoveryCondition {
    param(
        [Parameter(Mandatory=$true)][int]$Attempts,
        [int]$DelayMilliseconds=0,
        [int]$ConsecutiveSuccesses=1,
        [Parameter(Mandatory=$true)][scriptblock]$Check,
        [scriptblock]$Sleep=$null
    )
    if($Attempts -lt 1){throw 'Attempts must be at least 1'}
    if($ConsecutiveSuccesses -lt 1){throw 'ConsecutiveSuccesses must be at least 1'}
    if($ConsecutiveSuccesses -gt $Attempts){throw 'ConsecutiveSuccesses cannot exceed Attempts'}
    if($null -eq $Sleep){$Sleep=${function:Invoke-RecoverySleep}}
    $successCount=0
    $lastDetail=$null
    $lastCode=$null
    for($attempt=1;$attempt -le $Attempts;$attempt++){
        $result=$null
        try{$result=& $Check $attempt}catch{$result=@{Status='Retry';Detail=$_.Exception.Message}}
        $status=$null
        $detail=$null
        $code=$null
        if($result -is [hashtable] -or $result -is [pscustomobject]){
            $status=[string](Get-RecoveryField $result 'Status')
            $detail=Get-RecoveryField $result 'Detail'
            $code=Get-RecoveryField $result 'Code'
            if([string]::IsNullOrEmpty($status)){
                if((Get-RecoveryField $result 'Ready') -eq $true){$status='Ready'}else{$status='Retry'}
            }
        }elseif($result -eq $true){$status='Ready'}else{$status='Retry'}
        if($null -ne $detail -and ![string]::IsNullOrEmpty([string]$detail)){$lastDetail=[string]$detail}
        if($null -ne $code){$lastCode=[string]$code}
        if($status -eq 'Ready'){
            $successCount++
            if($successCount -ge $ConsecutiveSuccesses){
                return [pscustomobject]@{ Ready=$true; Fatal=$false; Attempts=$attempt; Detail=$lastDetail; Code=$null }
            }
        }elseif($status -eq 'Fatal'){
            return [pscustomobject]@{ Ready=$false; Fatal=$true; Attempts=$attempt; Detail=$lastDetail; Code=$lastCode }
        }else{
            $successCount=0
        }
        if($attempt -lt $Attempts -and $DelayMilliseconds -gt 0){& $Sleep $DelayMilliseconds}
    }
    return [pscustomobject]@{ Ready=$false; Fatal=$false; Attempts=$Attempts; Detail=$lastDetail; Code=$lastCode }
}

function Test-RecoveryHttpStatus {
    param([Parameter(Mandatory=$true)][string]$Url,[int[]]$AllowedStatusCodes=@(200),[int]$TimeoutSeconds=3)
    try{
        Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
        $handler=New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy=$false
        $client=New-Object System.Net.Http.HttpClient -ArgumentList $handler
        try{
            $client.Timeout=[TimeSpan]::FromSeconds([Math]::Max(1,$TimeoutSeconds))
            $response=$client.GetAsync($Url).GetAwaiter().GetResult()
            try{
                $code=[int]$response.StatusCode
                return ($AllowedStatusCodes -contains $code)
            }finally{$response.Dispose()}
        }finally{$client.Dispose()}
    }catch{return $false}
}

function Wait-RecoveryVolume {
    param(
        [Parameter(Mandatory=$true)][scriptblock]$Verify,
        [int]$WaitSeconds=0,
        [int]$IntervalSeconds=5,
        [scriptblock]$Sleep=$null
    )
    if($WaitSeconds -lt 0){throw 'WaitSeconds cannot be negative'}
    if($IntervalSeconds -lt 1){throw 'IntervalSeconds must be at least 1'}
    if($null -eq $Sleep){$Sleep=${function:Invoke-RecoverySleep}}
    $attempts=1
    $delay=0
    if($WaitSeconds -gt 0){
        $attempts=[int][Math]::Floor($WaitSeconds/$IntervalSeconds)+1
        $delay=$IntervalSeconds*1000
    }
    $check={
        param($attempt)
        try{
            $result=& $Verify $attempt
            if($result -eq $false){return @{Status='Retry';Detail='volume not verified'}}
            return $true
        }catch{return @{Status='Retry';Detail=$_.Exception.Message}}
    }.GetNewClosure()
    return Wait-RecoveryCondition -Attempts $attempts -DelayMilliseconds $delay -Check $check -Sleep $Sleep
}

function Wait-RecoveryHttp {
    param(
        [Parameter(Mandatory=$true)][string]$Url,
        [int[]]$AllowedStatusCodes=@(200),
        [int]$Attempts=60,
        [int]$DelayMilliseconds=1000,
        [int]$TimeoutSeconds=3,
        [scriptblock]$Sleep=$null
    )
    if($null -eq $Sleep){$Sleep=${function:Invoke-RecoverySleep}}
    $testHttpStatus=${function:Test-RecoveryHttpStatus}
    $check={
        param($attempt)
        if(& $testHttpStatus -Url $Url -AllowedStatusCodes $AllowedStatusCodes -TimeoutSeconds $TimeoutSeconds){return $true}
        return $false
    }.GetNewClosure()
    return Wait-RecoveryCondition -Attempts $Attempts -DelayMilliseconds $DelayMilliseconds -Check $check -Sleep $Sleep
}

function Test-RecoveryServiceReadiness {
    param(
        [Parameter(Mandatory=$true)][int]$ExpectedProcessId,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [int]$Port=0,
        [scriptblock]$Probe=$null,
        [Parameter(Mandatory=$true)][scriptblock]$GetListeners,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess,
        [bool]$RequireListener=$false,
        [string[]]$AllowedListenerAddresses=@('127.0.0.1','::1'),
        [scriptblock]$Matcher=$null
    )
    $current=& $GetProcess $ExpectedProcessId
    if($null -eq $current){
        return @{Status='Fatal';Code='ProcessGone';Detail="process $ExpectedProcessId exited"}
    }
    if(-not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        return @{Status='Retry';Detail="process $ExpectedProcessId identity not ready"}
    }
    if($RequireListener){
        $listeners=@(& $GetListeners $Port | Where-Object { $null -ne $_ })
        $status=Get-RecoveryListenerStatus $listeners -AllowedAddresses $AllowedListenerAddresses
        if(!$status.Present){return @{Status='Retry';Detail="listening port $Port not ready"}}
        if(!$status.ValidLoopback){return @{Status='Fatal';Code='Conflict';Detail="port $Port listener is not loopback"}}
        if($status.OwnerIds.Count -ne 1){return @{Status='Fatal';Code='Conflict';Detail="port $Port has multiple listener owners"}}
        if([int]$status.OwnerIds[0] -ne $ExpectedProcessId){
            return @{Status='Fatal';Code='Conflict';Detail="port $Port is owned by another process"}
        }
    }
    if($null -ne $Probe){
        $probeResult=$null
        try{$probeResult=& $Probe}catch{return @{Status='Retry';Detail=$_.Exception.Message}}
        if($probeResult -is [hashtable] -or $probeResult -is [pscustomobject]){
            $probeStatus=[string](Get-RecoveryField $probeResult 'Status')
            $probeDetail=Get-RecoveryField $probeResult 'Detail'
            if($probeStatus -eq 'Fatal'){return @{Status='Fatal';Detail=[string]$probeDetail}}
            if($probeStatus -eq 'Ready'){return @{Status='Ready'}}
            if($probeStatus -eq 'Retry'){return @{Status='Retry';Detail=[string]$probeDetail}}
            if((Get-RecoveryField $probeResult 'Ready') -eq $true){return @{Status='Ready'}}
            return @{Status='Retry';Detail=[string]$probeDetail}
        }
        if($probeResult -eq $true){return @{Status='Ready'}}
        return @{Status='Retry'}
    }
    return @{Status='Ready'}
}

function Get-RecoveryNativeProcessListeners {
    param([int]$ProcessId)
    try{return @(Get-NetTCPConnection -State Listen -OwningProcess ([int]$ProcessId) -ErrorAction SilentlyContinue)}catch{return @()}
}

function Get-RecoveryLivePorts {
    return @(3210,3220,8080,8081,8191,9696,15432,16379,18096,25601)
}

function Test-RecoveryProcessOwnsLivePort {
    param([int]$ProcessId,[scriptblock]$GetListeners)
    if($null -eq $GetListeners){return $false}
    foreach($port in @(Get-RecoveryLivePorts)){
        $listeners=@(& $GetListeners $port | Where-Object { $null -ne $_ })
        foreach($listener in $listeners){
            $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
            if($null -eq $ownerRaw){continue}
            $ownerId=0
            if(-not [int]::TryParse([string]$ownerRaw,[ref]$ownerId)){continue}
            if($ownerId -ne $ProcessId){continue}
            $localPort=Get-RecoveryField $listener 'LocalPort'
            if($null -ne $localPort){
                $portValue=0
                if([int]::TryParse([string]$localPort,[ref]$portValue) -and $portValue -ne $port){continue}
            }
            return $true
        }
    }
    return $false
}

function Test-RecoveryProcessOwnsOtherPort {
    param([int]$ProcessId,[int]$ExpectedPort=0,[scriptblock]$GetProcessListeners=$null,[scriptblock]$GetListeners=$null)
    $listeners=@()
    if($null -ne $GetProcessListeners){
        $listeners=@(& $GetProcessListeners $ProcessId | Where-Object { $null -ne $_ })
    }elseif($null -ne $GetListeners){
        foreach($port in @(@(Get-RecoveryLivePorts)+@($ExpectedPort) | Sort-Object -Unique)){
            foreach($listener in @(& $GetListeners $port | Where-Object { $null -ne $_ })){
                $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
                if($null -ne $ownerRaw -and [int]$ownerRaw -eq $ProcessId){$listeners+=$listener}
            }
        }
    }else{return $false}
    foreach($listener in $listeners){
        $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
        if($null -ne $ownerRaw -and [int]$ownerRaw -ne $ProcessId){continue}
        $localPort=Get-RecoveryField $listener 'LocalPort'
        if($null -eq $localPort){continue}
        $portValue=0
        if([int]::TryParse([string]$localPort,[ref]$portValue)){
            if($ExpectedPort -le 0 -or $portValue -ne $ExpectedPort){return $true}
        }
    }
    return $false
}

function ConvertTo-RecoveryStartTime {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if([string]::IsNullOrWhiteSpace($Value)){return $null}
    $parsed=[DateTimeOffset]::MinValue
    if(-not [DateTimeOffset]::TryParse($Value.Trim(),[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind,[ref]$parsed)){return $null}
    return $parsed
}

function Test-RecoveryStartIdentityEqual {
    param([AllowNull()][AllowEmptyString()][string]$Left,[AllowNull()][AllowEmptyString()][string]$Right)
    $a=ConvertTo-RecoveryStartTime $Left
    $b=ConvertTo-RecoveryStartTime $Right
    if($null -eq $a -or $null -eq $b){return $false}
    return ($a.UtcTicks -eq $b.UtcTicks)
}

function Test-RecoveryPathUnderRoot {
    param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][string]$Root)
    $left=(Get-RecoveryCanonicalPathOrFull $Path).TrimEnd([char[]]@('\','/'))
    $right=(Get-RecoveryCanonicalPathOrFull $Root).TrimEnd([char[]]@('\','/'))
    if(Test-RecoveryPathEqual $left $right){return $true}
    $separator=[IO.Path]::DirectorySeparatorChar
    return $left.StartsWith(($right+[string]$separator),[StringComparison]::OrdinalIgnoreCase)
}

function Assert-RecoveryRehearsalPath {
    param([AllowNull()][AllowEmptyString()][string]$Path=$null)
    if(-not (Test-RecoveryRehearsalMode)){return}
    $rootRaw=[string]$env:MM_REHEARSAL_ROOT
    if([string]::IsNullOrWhiteSpace($rootRaw)){throw 'Rehearsal root is required'}
    $root=Get-RecoveryCanonicalPathOrFull $rootRaw
    $runtime=Join-Path $root '.runtime'
    if(Test-Path -LiteralPath $runtime){
        $resolvedRuntime=Get-RecoveryCanonicalPath -Path $runtime
        if(-not (Test-RecoveryPathUnderRoot -Path $resolvedRuntime -Root $root)){
            throw "Rehearsal .runtime resolves outside rehearsal root: $resolvedRuntime"
        }
    }
    if(-not [string]::IsNullOrWhiteSpace($Path)){
        $full=[IO.Path]::GetFullPath($Path)
        $existing=$full
        while(-not (Test-Path -LiteralPath $existing)){
            $parent=[IO.Path]::GetDirectoryName($existing)
            if([string]::IsNullOrEmpty($parent) -or $parent -eq $existing){break}
            $existing=$parent
        }
        $resolvedExisting=Get-RecoveryCanonicalPathOrFull $existing
        $suffix=$full.Substring($existing.Length).TrimStart([char[]]@('\','/'))
        $resolved=if([string]::IsNullOrEmpty($suffix)){$resolvedExisting}else{Join-Path $resolvedExisting $suffix}
        if(-not (Test-RecoveryPathUnderRoot -Path $resolved -Root $root)){
            throw "Rehearsal path $Path resolves outside rehearsal root $root"
        }
    }
}

function Test-RecoveryPidOwnership {
    param(
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [AllowNull()][AllowEmptyString()][string]$PidFile=$null,
        $Process=$null,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [scriptblock]$Matcher=$null,
        [hashtable]$Adapters=@{},
        [int]$Port=0
    )
    $result=[pscustomobject]@{ Owned=$false; Reason=''; StartIdentity=$null }
    if($null -eq $Process){$result.Reason='process not running'; return $result}
    if(-not (Test-RecoveryProcessIdentity -Process $Process -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        $result.Reason='process identity mismatch'; return $result
    }
    if([string]::IsNullOrWhiteSpace($PidFile)){$result.Reason='pid file missing'; return $result}
    $pidInfo=Read-RecoveryPidFile -Path $PidFile
    if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $ProcessId){
        $result.Reason='pid file does not match process'; return $result
    }
    $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
    $currentStart=''
    try{$currentStart=[string](& $getStartIdentity $ProcessId)}catch{$currentStart=''}
    $result.StartIdentity=$currentStart
    if($null -eq (ConvertTo-RecoveryStartTime $currentStart)){
        $result.Reason='current start time is missing or unparseable'; return $result
    }
    $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
    if($null -eq (ConvertTo-RecoveryStartTime $recordedStart)){
        $result.Reason='recorded start time is missing or unparseable'; return $result
    }
    if(-not (Test-RecoveryStartIdentityEqual $recordedStart $currentStart)){
        $result.Reason='start time mismatch'; return $result
    }
    $getProcessListeners=Get-RecoveryAdapter $Adapters 'GetProcessListeners' ${function:Get-RecoveryNativeProcessListeners}
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    if(Test-RecoveryProcessOwnsOtherPort -ProcessId $ProcessId -ExpectedPort $Port -GetProcessListeners $getProcessListeners -GetListeners $getListeners){
        $result.Reason='process owns a listener on another port'; return $result
    }
    $result.Owned=$true
    return $result
}

function Stop-RecoveryVerifiedProcess {
    param(
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [hashtable]$Adapters=@{},
        [int]$WaitAttempts=10,
        [int]$WaitDelayMilliseconds=200,
        [scriptblock]$Matcher=$null,
        [AllowNull()][AllowEmptyString()][string]$PidFile=$null,
        [AllowNull()][AllowEmptyString()][string]$ExpectedStartIdentity='',
        [int]$Port=0,
        [switch]$RehearsalOwned
    )
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $stopProcess=Get-RecoveryAdapter $Adapters 'StopProcess' ${function:Stop-RecoveryNativeProcess}
    $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
    $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    if(-not [string]::IsNullOrWhiteSpace($PidFile)){Assert-RecoveryRehearsalPath -Path $PidFile}
    $current=& $getProcess $ProcessId
    if($null -eq $current){
        return [pscustomobject]@{ Stopped=$false; Gone=$true; Preserved=$false; Detail='process not running' }
    }
    if((Test-RecoveryRehearsalMode) -and -not $RehearsalOwned){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='rehearsal mode refuses to stop a pre-existing process' }
    }
    if(-not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='identity mismatch; preserved process' }
    }
    $currentStart=''
    try{$currentStart=[string](& $getStartIdentity $ProcessId)}catch{$currentStart=''}
    if($null -eq (ConvertTo-RecoveryStartTime $currentStart)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='current start time is missing or unparseable; preserved process' }
    }
    if(-not [string]::IsNullOrWhiteSpace($ExpectedStartIdentity)){
        if(-not (Test-RecoveryStartIdentityEqual $ExpectedStartIdentity $currentStart)){
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='start time mismatch; preserved process' }
        }
    }
    if(-not [string]::IsNullOrWhiteSpace($PidFile)){
        $pidInfo=Read-RecoveryPidFile -Path $PidFile
        if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $ProcessId){
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='pid file does not match process; preserved process' }
        }
        $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
        if($null -eq (ConvertTo-RecoveryStartTime $recordedStart)){
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='recorded start time is missing or unparseable; preserved process' }
        }
        if(-not (Test-RecoveryStartIdentityEqual $recordedStart $currentStart)){
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='start time mismatch; preserved process' }
        }
    }
    if($Port -gt 0){
        $getProcessListeners=Get-RecoveryAdapter $Adapters 'GetProcessListeners' ${function:Get-RecoveryNativeProcessListeners}
        if(Test-RecoveryProcessOwnsOtherPort -ProcessId $ProcessId -ExpectedPort $Port -GetProcessListeners $getProcessListeners -GetListeners $getListeners){
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='process owns a listener on another port; preserved process' }
        }
    }
    if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId $ProcessId -GetListeners $getListeners)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='rehearsal mode refuses to stop a process owning a live port' }
    }
    & $stopProcess $ProcessId
    $testIdentity=${function:Test-RecoveryProcessIdentity}
    $waitCheck={
        param($attempt)
        $now=& $getProcess $ProcessId
        if($null -eq $now -or -not (& $testIdentity -Process $now -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
            return $true
        }
        return $false
    }.GetNewClosure()
    $wait=Wait-RecoveryCondition -Attempts $WaitAttempts -DelayMilliseconds $WaitDelayMilliseconds -Check $waitCheck -Sleep $sleep
    if($wait.Ready){
        return [pscustomobject]@{ Stopped=$true; Gone=$true; Preserved=$false; Detail=$null }
    }
    return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail="process $ProcessId did not stop" }
}
function Stop-RecoveryService {
    param(
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [string]$PidFile=$null,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [hashtable]$Adapters=@{},
        [int]$WaitAttempts=10,
        [int]$WaitDelayMilliseconds=200,
        [scriptblock]$Matcher=$null,
        [AllowNull()][AllowEmptyString()][string]$ExpectedStartIdentity='',
        [int]$Port=0,
        [switch]$RehearsalOwned
    )
    $result=Stop-RecoveryVerifiedProcess -ProcessId $ProcessId -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Adapters $Adapters -WaitAttempts $WaitAttempts -WaitDelayMilliseconds $WaitDelayMilliseconds -Matcher $Matcher -PidFile $PidFile -ExpectedStartIdentity $ExpectedStartIdentity -Port $Port -RehearsalOwned:$RehearsalOwned
    if($result.Gone -and -not $result.Preserved -and ![string]::IsNullOrEmpty($PidFile)){
        Remove-RecoveryPidFileIfMatch -Path $PidFile -ProcessId $ProcessId
    }
    return $result
}

function Stop-RecoveryVerifiedProcessTree {
    param(
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [string]$ExpectedStartIdentity='',
        [string]$PidFile=$null,
        [hashtable]$Adapters=@{},
        [int]$GracefulTimeoutMilliseconds=3000,
        [int]$PollMilliseconds=200,
        [int]$ForceWaitAttempts=10,
        [int]$ForceWaitDelayMilliseconds=200,
        [scriptblock]$Matcher=$null
    )
    if($GracefulTimeoutMilliseconds -lt 0 -or $GracefulTimeoutMilliseconds -gt 60000){throw 'GracefulTimeoutMilliseconds must be between 0 and 60000'}
    if($PollMilliseconds -lt 1 -or $PollMilliseconds -gt 5000){throw 'PollMilliseconds must be between 1 and 5000'}
    if($ForceWaitAttempts -lt 1 -or $ForceWaitDelayMilliseconds -lt 0){throw 'Invalid bounded retry settings'}
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
    $getTree=Get-RecoveryAdapter $Adapters 'GetProcessTree' ${function:Get-RecoveryNativeProcessTree}
    $requestGraceful=Get-RecoveryAdapter $Adapters 'RequestGracefulStop' ${function:Request-RecoveryNativeGracefulStop}
    $stopProcess=Get-RecoveryAdapter $Adapters 'StopProcess' ${function:Stop-RecoveryNativeProcess}
    $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    if(-not [string]::IsNullOrWhiteSpace($PidFile)){Assert-RecoveryRehearsalPath -Path $PidFile}
    $current=& $getProcess $ProcessId
    if($null -eq $current){
        return [pscustomobject]@{ Stopped=$false; Gone=$true; Preserved=$false; Detail='process not running'; ProcessId=$ProcessId; TreeIds=@() }
    }
    if(Test-RecoveryRehearsalMode){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='rehearsal mode refuses to stop a pre-existing process'; ProcessId=$ProcessId; TreeIds=@() }
    }
    if(-not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='identity mismatch; preserved process'; ProcessId=$ProcessId; TreeIds=@() }
    }
    $rootStart=[string](& $getStartIdentity $ProcessId)
    if($null -eq (ConvertTo-RecoveryStartTime $rootStart)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail="cannot verify start time for process $ProcessId"; ProcessId=$ProcessId; TreeIds=@() }
    }
    if(-not [string]::IsNullOrWhiteSpace($ExpectedStartIdentity) -and -not (Test-RecoveryStartIdentityEqual $ExpectedStartIdentity $rootStart)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='start time mismatch; preserved process'; ProcessId=$ProcessId; TreeIds=@() }
    }
    $tree=@(& $getTree $ProcessId | Where-Object { $null -ne $_ })
    if($tree.Count -eq 0){$tree=@([pscustomobject]@{ Id=$ProcessId; ParentId=0; Path=$null; CommandLine=$null; StartIdentity=$rootStart })}
    $captured=@()
    $seen=@{}
    $starts=@{}
    $starts[$ProcessId]=$rootStart
    $captured+=[pscustomobject]@{ Id=$ProcessId; StartIdentity=$rootStart; ParentId=0 }
    $seen[$ProcessId]=$true
    $pending=@()
    foreach($item in $tree){
        $id=[int](Get-RecoveryField $item 'Id')
        if($id -lt 1 -or $id -eq $ProcessId -or $seen.ContainsKey($id)){continue}
        $start=[string](& $getStartIdentity $id)
        if([string]::IsNullOrWhiteSpace($start)){$start=[string](Get-RecoveryField $item 'StartIdentity')}
        if([string]::IsNullOrWhiteSpace($start)){continue}
        $pending+=[pscustomobject]@{ Id=$id; StartIdentity=$start; ParentId=[int](Get-RecoveryField $item 'ParentId') }
    }
    $progress=$true
    while($progress){
        $progress=$false
        foreach($entry in @($pending)){
            if($seen.ContainsKey($entry.Id)){continue}
            if(-not $starts.ContainsKey($entry.ParentId)){continue}
            $parentStart=[string]$starts[$entry.ParentId]
            $parentTime=[DateTimeOffset]::MinValue
            $childTime=[DateTimeOffset]::MinValue
            if(-not [DateTimeOffset]::TryParse($parentStart,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind,[ref]$parentTime)){continue}
            if(-not [DateTimeOffset]::TryParse($entry.StartIdentity,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::RoundtripKind,[ref]$childTime)){continue}
            if($childTime -lt $parentTime){continue}
            $seen[$entry.Id]=$true
            $starts[$entry.Id]=$entry.StartIdentity
            $captured+=[pscustomobject]@{ Id=$entry.Id; StartIdentity=$entry.StartIdentity; ParentId=$entry.ParentId }
            $progress=$true
        }
    }
    $isGone={
        param($entry)
        $now=& $getProcess ([int]$entry.Id)
        if($null -eq $now){return $true}
        $nowStart=[string](& $getStartIdentity ([int]$entry.Id))
        if([string]::IsNullOrWhiteSpace($nowStart)){return $false}
        return ($nowStart -cne [string]$entry.StartIdentity)
    }.GetNewClosure()
    if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId $ProcessId -GetListeners $getListeners)){
        return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail='rehearsal mode refuses to stop a process owning a live port'; ProcessId=$ProcessId; TreeIds=@() }
    }
    & $requestGraceful $ProcessId
    $allGone=$false
    if($GracefulTimeoutMilliseconds -gt 0){
        $attempts=[int][Math]::Ceiling($GracefulTimeoutMilliseconds/$PollMilliseconds)
        for($attempt=1;$attempt -le $attempts;$attempt++){
            $allGone=$true
            foreach($entry in $captured){ if(-not (& $isGone $entry)){ $allGone=$false; break } }
            if($allGone){break}
            if($attempt -lt $attempts){& $sleep $PollMilliseconds}
        }
    }else{
        $allGone=$true
        foreach($entry in $captured){ if(-not (& $isGone $entry)){ $allGone=$false; break } }
    }
    if(-not $allGone){
        $ordered=@($captured | Sort-Object @{Expression={ if([int]$_.Id -eq $ProcessId){1}else{0} }})
        foreach($entry in $ordered){
            $now=& $getProcess ([int]$entry.Id)
            if($null -eq $now){continue}
            $nowStart=[string](& $getStartIdentity ([int]$entry.Id))
            if([string]::IsNullOrWhiteSpace($nowStart) -or $nowStart -cne [string]$entry.StartIdentity){continue}
            if((Test-RecoveryRehearsalMode) -and (Test-RecoveryProcessOwnsLivePort -ProcessId ([int]$entry.Id) -GetListeners $getListeners)){continue}
            & $stopProcess ([int]$entry.Id)
        }
        $waitCheck={
            param($attempt)
            foreach($entry in $captured){ if(-not (& $isGone $entry)){ return $false } }
            return $true
        }.GetNewClosure()
        $wait=Wait-RecoveryCondition -Attempts $ForceWaitAttempts -DelayMilliseconds $ForceWaitDelayMilliseconds -Check $waitCheck -Sleep $sleep
        if(-not $wait.Ready){
            $alive=@()
            foreach($entry in $captured){ if(-not (& $isGone $entry)){ $alive+=[int]$entry.Id } }
            return [pscustomobject]@{ Stopped=$false; Gone=$false; Preserved=$true; Detail=("process(es) did not stop: "+($alive -join ', ')); ProcessId=$ProcessId; TreeIds=@($captured | ForEach-Object { [int]$_.Id }) }
        }
    }
    if(-not [string]::IsNullOrEmpty($PidFile)){ Remove-RecoveryPidFileIfMatch -Path $PidFile -ProcessId $ProcessId }
    return [pscustomobject]@{ Stopped=$true; Gone=$true; Preserved=$false; Detail=$null; ProcessId=$ProcessId; TreeIds=@($captured | ForEach-Object { [int]$_.Id }) }
}

function Get-RecoveryNativeProcessStartIdentity {
    param([int]$ProcessId)
    try{$item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$ProcessId) -ErrorAction Stop}catch{return $null}
    if($null -eq $item -or $null -eq $item.CreationDate){return $null}
    $created=$item.CreationDate
    if($created -is [DateTime]){return $created.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}
    return [string]$created
}

function Get-RecoveryNativeProcessTree {
    param([Parameter(Mandatory=$true)][int]$ProcessId)
    try{$items=@(Get-CimInstance Win32_Process -ErrorAction Stop)}catch{return @()}
    $byId=@{}
    $byParent=@{}
    foreach($item in $items){
        $id=[int]$item.ProcessId
        $parent=[int]$item.ParentProcessId
        $byId[$id]=$item
        if(-not $byParent.ContainsKey($parent)){$byParent[$parent]=@()}
        $byParent[$parent]+=$id
    }
    if(-not $byId.ContainsKey($ProcessId)){return @()}
    $result=@()
    $queue=New-Object System.Collections.Queue
    $queue.Enqueue($ProcessId)
    $seen=@{}
    while($queue.Count -gt 0){
        $current=[int]$queue.Dequeue()
        if($seen.ContainsKey($current)){continue}
        $seen[$current]=$true
        $item=$byId[$current]
        if($null -eq $item){continue}
        $path=$item.ExecutablePath
        if([string]::IsNullOrWhiteSpace([string]$path)){
            try{$path=(Get-Process -Id $current -ErrorAction Stop).Path}catch{$path=$null}
        }
        $start=''
        $created=$item.CreationDate
        if($created -is [DateTime]){$start=$created.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}elseif($null -ne $created){$start=[string]$created}
        $result+=[pscustomobject]@{ Id=$current; ParentId=[int]$item.ParentProcessId; Path=$path; CommandLine=$item.CommandLine; StartIdentity=$start }
        if($byParent.ContainsKey($current)){
            foreach($child in @($byParent[$current])){
                $childItem=$byId[[int]$child]
                if($null -eq $childItem){continue}
                if(-not ($item.CreationDate -is [DateTime]) -or -not ($childItem.CreationDate -is [DateTime])){continue}
                if($childItem.CreationDate.ToUniversalTime() -lt $item.CreationDate.ToUniversalTime()){continue}
                $queue.Enqueue([int]$child)
            }
        }
    }
    return $result
}

function Request-RecoveryNativeGracefulStop {
    param([Parameter(Mandatory=$true)][int]$ProcessId)
    try{
        $taskkill=Join-Path $env:SystemRoot 'System32\taskkill.exe'
        if(Test-Path -LiteralPath $taskkill -PathType Leaf){
            & $taskkill /PID $ProcessId 2>$null | Out-Null
        }else{
            Stop-Process -Id $ProcessId -ErrorAction SilentlyContinue
        }
    }catch{}
}

function Enter-RecoveryLock {
    param([Parameter(Mandatory=$true)][string]$Name,[int]$TimeoutMilliseconds=5000)
    $mutex=New-Object System.Threading.Mutex($false,('MediaManager.ServiceRecovery.'+$Name))
    $acquired=$false
    try{$acquired=$mutex.WaitOne($TimeoutMilliseconds)}catch [System.Threading.AbandonedMutexException]{$acquired=$true}
    if(!$acquired){
        $mutex.Dispose()
        return $null
    }
    return $mutex
}

function Exit-RecoveryLock {
    param($Mutex)
    if($null -eq $Mutex){return}
    try{[void]$Mutex.ReleaseMutex()}catch{}
    try{$Mutex.Dispose()}catch{}
}

function Assert-RecoveryStartupGrace {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [AllowNull()][AllowEmptyString()][string]$StartIdentity,
        [int]$StartupAttempts,
        [int]$StartupDelayMilliseconds,
        [switch]$Rehearsal
    )
    if($Rehearsal){return}
    $startTime=ConvertTo-RecoveryStartTime $StartIdentity
    if($null -eq $startTime){
        throw "$Name existing process $ProcessId has a missing or unparseable start time; preserving existing process"
    }
    $graceSeconds=[Math]::Max(60,[Math]::Ceiling(($StartupAttempts*$StartupDelayMilliseconds)/1000))
    $ageSeconds=([DateTimeOffset]::UtcNow-$startTime.ToUniversalTime()).TotalSeconds
    if($ageSeconds -lt $graceSeconds){
        throw "$Name existing process $ProcessId is within its startup grace period ($([Math]::Floor($ageSeconds))s of ${graceSeconds}s); preserving existing process"
    }
}

function Start-RecoveryService {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [int]$Port=0,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [Parameter(Mandatory=$true)][string]$PidFile,
        [Parameter(Mandatory=$true)][scriptblock]$Start,
        [scriptblock]$Probe=$null,
        [int]$StartupAttempts=30,
        [int]$StartupDelayMilliseconds=500,
        [int]$ConsecutiveSuccesses=1,
        [int]$StopAttempts=10,
        [int]$StopDelayMilliseconds=200,
        [hashtable]$Adapters=@{},
        [string[]]$AllowedListenerAddresses=@('127.0.0.1','::1'),
        [scriptblock]$ProcessMatcher=$null,
        [switch]$CheckOnly
    )
    if($StartupAttempts -lt 1 -or $StartupDelayMilliseconds -lt 0 -or $StopAttempts -lt 1 -or $StopDelayMilliseconds -lt 0){
        throw 'Invalid bounded retry settings'
    }
    if($ConsecutiveSuccesses -lt 1 -or $ConsecutiveSuccesses -gt $StartupAttempts){
        throw 'Invalid consecutive success settings'
    }
    $allowedAddresses=@(Resolve-RecoveryAllowedListenerAddresses -AllowedListenerAddresses $AllowedListenerAddresses)
    $lock=$null
    if(-not $CheckOnly){
        $lock=Enter-RecoveryLock -Name $Name
        if($null -eq $lock){throw "$Name startup is already in progress"}
    }
    try{
        $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
        $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
        $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
        $stopProcess=Get-RecoveryAdapter $Adapters 'StopProcess' ${function:Stop-RecoveryNativeProcess}
        $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
        $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
        $getProcessListeners=Get-RecoveryAdapter $Adapters 'GetProcessListeners' ${function:Get-RecoveryNativeProcessListeners}
        $testReadiness=${function:Test-RecoveryServiceReadiness}
        $tokens=@($RequiredTokens | Where-Object { $null -ne $_ })
        $requireListener=($Port -gt 0)
        $rehearsal=(Test-RecoveryRehearsalMode)
        $preexistingIds=@()
        if($rehearsal){
            Assert-RecoveryRehearsalPath -Path $PidFile
            $initialCandidates=@(& $findProcesses $ExpectedPath | Where-Object { $null -ne $_ })
            foreach($candidate in $initialCandidates){
                $candidateId=[int](Get-RecoveryField $candidate 'Id')
                if($candidateId -gt 0){$preexistingIds+=$candidateId}
            }
            if($requireListener){
                foreach($listener in @(& $getListeners $Port | Where-Object { $null -ne $_ })){
                    $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
                    if($null -ne $ownerRaw){
                        $ownerValue=0
                        if([int]::TryParse([string]$ownerRaw,[ref]$ownerValue) -and $ownerValue -gt 0){$preexistingIds+=$ownerValue}
                    }
                }
            }
            $preexistingIds=@($preexistingIds | Sort-Object -Unique)
        }
        $recovered=$false

        if($requireListener){
            $listeners=@(& $getListeners $Port | Where-Object { $null -ne $_ })
            $listenerStatus=Get-RecoveryListenerStatus $listeners -AllowedAddresses $allowedAddresses
            if($listenerStatus.Present){
                if(!$listenerStatus.ValidLoopback){throw "$Name listener on port $Port is not loopback; preserving existing listener"}
                if($listenerStatus.OwnerIds.Count -ne 1){throw "$Name has multiple listener owners on port $Port; preserving existing processes"}
                $ownerId=[int]$listenerStatus.OwnerIds[0]
                if($rehearsal -and ($preexistingIds -contains $ownerId)){
                    throw "$Name listener on port $Port belongs to a pre-existing process; rehearsal mode refuses to adopt it"
                }
                $owner=& $getProcess $ownerId
                if($null -eq $owner){throw "$Name listener on port $Port is owned by unavailable process $ownerId; preserving existing listener"}
                if(-not (Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)){
                    throw "$Name port $Port is owned by another process; preserving existing listener"
                }
                if($rehearsal -and (Test-RecoveryProcessOwnsLivePort -ProcessId $ownerId -GetListeners $getListeners)){
                    throw "$Name listener on port $Port belongs to a process that owns a live port; preserving existing listener"
                }
                $candidates=@(& $findProcesses $ExpectedPath | Where-Object { $null -ne $_ })
                $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)
                if($rehearsal){
                    $matched=@($matched | Where-Object { $preexistingIds -notcontains [int](Get-RecoveryField $_ 'Id') })
                }
                $duplicates=@($matched | Where-Object { [int](Get-RecoveryField $_ 'Id') -ne $ownerId })
                if($duplicates.Count -gt 0){
                    $ids=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
                    throw "$Name has duplicate managed processes ($($ids -join ', ')); preserving existing processes"
                }
                $ownerStart=''
                try{$ownerStart=[string](& $getStartIdentity $ownerId)}catch{$ownerStart=''}
                if($null -eq (ConvertTo-RecoveryStartTime $ownerStart)){
                    throw "$Name listener on port $Port has a missing or unparseable start time; preserving existing listener"
                }
                $pidInfo=Read-RecoveryPidFile -Path $PidFile
                if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $ownerId){
                    throw "$Name listener on port $Port is not owned by this root's PID record; preserving existing listener"
                }
                $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
                if(-not [string]::IsNullOrWhiteSpace($recordedStart)){
                    if(-not (Test-RecoveryStartIdentityEqual $recordedStart $ownerStart)){
                        throw "$Name listener on port $Port start time does not match its PID record; preserving existing listener"
                    }
                }else{
                    $lastWrite=Get-RecoveryField $pidInfo 'LastWriteTimeUtc'
                    $startTime=ConvertTo-RecoveryStartTime $ownerStart
                    $fileTime=[DateTimeOffset]::MinValue
                    if($lastWrite -is [DateTime]){$fileTime=[DateTimeOffset]$lastWrite.ToUniversalTime()}
                    elseif($lastWrite -is [DateTimeOffset]){$fileTime=$lastWrite.ToUniversalTime()}
                    if($fileTime -le [DateTimeOffset]::MinValue -or $null -eq $startTime -or $startTime -gt $fileTime.AddSeconds(2)){
                        throw "$Name listener on port $Port has a legacy PID record that cannot be verified; preserving existing listener"
                    }
                }
                $existingCheck={
                    param($attempt)
                    & $testReadiness -ExpectedProcessId $ownerId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Port $Port -Probe $Probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $requireListener -AllowedListenerAddresses $allowedAddresses -Matcher $ProcessMatcher
                }.GetNewClosure()
                $wait=Wait-RecoveryCondition -Attempts $StartupAttempts -DelayMilliseconds $StartupDelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -Check $existingCheck -Sleep $sleep
                if(!$wait.Ready){
                    $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){'not ready'}else{[string]$wait.Detail}
                    if($CheckOnly -or $wait.Fatal -or $wait.Attempts -lt 2){
                        throw "$Name existing process $ownerId failed health check ($detail); preserving existing process"
                    }
                    $ownership=Test-RecoveryPidOwnership -ProcessId $ownerId -PidFile $PidFile -Process $owner -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher -Adapters $Adapters -Port $Port
                    if(-not $ownership.Owned){
                        throw "$Name existing process $ownerId failed health check ($detail) and ownership is unproven ($($ownership.Reason)); preserving existing process"
                    }
                    Assert-RecoveryStartupGrace -Name $Name -ProcessId $ownerId -StartIdentity $ownerStart -StartupAttempts $StartupAttempts -StartupDelayMilliseconds $StartupDelayMilliseconds -Rehearsal:$rehearsal
                    $stopResult=Stop-RecoveryService -ProcessId $ownerId -PidFile $PidFile -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher -ExpectedStartIdentity $ownerStart -Port $Port
                    if(!$stopResult.Gone -or $stopResult.Preserved){
                        throw "$Name unhealthy managed process $ownerId could not be stopped safely; preserving existing process"
                    }
                    $recovered=$true
                }else{
                    $repaired=$false
                    if(-not $CheckOnly -and [string]::IsNullOrWhiteSpace($recordedStart)){
                        Write-RecoveryPidFile -Path $PidFile -ProcessId $ownerId -StartIdentity $ownerStart
                        $repaired=$true
                    }
                    return [pscustomobject]@{ Name=$Name; Status='Adopted'; ProcessId=$ownerId; Started=$false; Healthy=$true; PidRepaired=$repaired; Recovered=$false; Attempts=$wait.Attempts }
                }
            }
        }

        $candidates=@(& $findProcesses $ExpectedPath | Where-Object { $null -ne $_ })
        $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)
        if($rehearsal){
            $matched=@($matched | Where-Object { $preexistingIds -notcontains [int](Get-RecoveryField $_ 'Id') })
        }
        if($matched.Count -gt 1){
            $ids=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
            throw "$Name has duplicate managed processes ($($ids -join ', ')); preserving existing processes"
        }
        if($matched.Count -eq 1){
            $existingId=[int](Get-RecoveryField $matched[0] 'Id')
            $orphanCheck={
                param($attempt)
                & $testReadiness -ExpectedProcessId $existingId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Port $Port -Probe $Probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $requireListener -AllowedListenerAddresses $allowedAddresses -Matcher $ProcessMatcher
            }.GetNewClosure()
            $wait=Wait-RecoveryCondition -Attempts $StartupAttempts -DelayMilliseconds $StartupDelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -Check $orphanCheck -Sleep $sleep
            if($wait.Ready){
                $pidInfo=Read-RecoveryPidFile -Path $PidFile
                if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $existingId){
                    throw "$Name existing process $existingId is not owned by this root's PID record; preserving existing process"
                }
                $existingStart=''
                try{$existingStart=[string](& $getStartIdentity $existingId)}catch{$existingStart=''}
                if($null -eq (ConvertTo-RecoveryStartTime $existingStart)){
                    throw "$Name existing process $existingId has a missing or unparseable start time; preserving existing process"
                }
                $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
                $repaired=$false
                if(-not [string]::IsNullOrWhiteSpace($recordedStart)){
                    if(-not (Test-RecoveryStartIdentityEqual $recordedStart $existingStart)){
                        throw "$Name existing process $existingId start time does not match its PID record; preserving existing process"
                    }
                }else{
                    $lastWrite=Get-RecoveryField $pidInfo 'LastWriteTimeUtc'
                    $startTime=ConvertTo-RecoveryStartTime $existingStart
                    $fileTime=[DateTimeOffset]::MinValue
                    if($lastWrite -is [DateTime]){$fileTime=[DateTimeOffset]$lastWrite.ToUniversalTime()}
                    elseif($lastWrite -is [DateTimeOffset]){$fileTime=$lastWrite.ToUniversalTime()}
                    if($fileTime -le [DateTimeOffset]::MinValue -or $null -eq $startTime -or $startTime -gt $fileTime.AddSeconds(2)){
                        throw "$Name existing process $existingId has a legacy PID record that cannot be verified; preserving existing process"
                    }
                    if(-not $CheckOnly){
                        Write-RecoveryPidFile -Path $PidFile -ProcessId $existingId -StartIdentity $existingStart
                        $repaired=$true
                    }
                }
                return [pscustomobject]@{ Name=$Name; Status='Adopted'; ProcessId=$existingId; Started=$false; Healthy=$true; PidRepaired=$repaired; Recovered=$false; Attempts=$wait.Attempts }
            }
            if($CheckOnly){
                $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){'not ready'}else{[string]$wait.Detail}
                throw "$Name existing process $existingId failed health check ($detail); preserving existing process"
            }
            if($wait.Fatal -and $wait.Code -eq 'ProcessGone'){
                # The previous managed process exited; replace any stale PID record by starting normally.
            }elseif($wait.Fatal){
                $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){'health check failed'}else{[string]$wait.Detail}
                if($wait.Code -eq 'Conflict'){
                    throw "$Name port $Port is owned by another process ($detail); preserving existing processes"
                }
                throw "$Name existing process $existingId failed health check ($detail); preserving existing process"
            }else{
                $still=& $getProcess $existingId
                if($null -eq $still -or -not (Test-RecoveryProcessIdentity -Process $still -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)){
                    # Process disappeared during the timeout; start normally.
                }else{
                    $ownership=Test-RecoveryPidOwnership -ProcessId $existingId -PidFile $PidFile -Process $still -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher -Adapters $Adapters -Port $Port
                    if(-not $ownership.Owned){
                        if($rehearsal){
                            # Another root's process is unrelated in rehearsal mode; leave it alone and start our own.
                        }else{
                            throw "$Name existing process $existingId ownership is unproven ($($ownership.Reason)); preserving existing process"
                        }
                    }else{
                        Assert-RecoveryStartupGrace -Name $Name -ProcessId $existingId -StartIdentity $ownership.StartIdentity -StartupAttempts $StartupAttempts -StartupDelayMilliseconds $StartupDelayMilliseconds -Rehearsal:$rehearsal
                        $stopResult=Stop-RecoveryService -ProcessId $existingId -PidFile $PidFile -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher -ExpectedStartIdentity $ownership.StartIdentity -Port $Port
                        if(!$stopResult.Gone -or $stopResult.Preserved){
                            throw "$Name unhealthy managed process $existingId could not be stopped safely; preserving existing process"
                        }
                        $recovered=$true
                    }
                }
            }
        }

        if($CheckOnly){throw "$Name is not running; start would be required"}
        $pidBefore=Read-RecoveryPidFile -Path $PidFile
        $startedProcess=$null
        try{$startedProcess=& $Start}catch{throw "$Name failed to start: $($_.Exception.Message)"}
        $newIdRaw=Get-RecoveryField $startedProcess 'Id'
        if($null -eq $newIdRaw){throw "$Name start did not return a process"}
        $newId=[int]$newIdRaw
        if($newId -lt 1){throw "$Name start returned an invalid process id"}
        if($rehearsal -and (Test-RecoveryProcessOwnsLivePort -ProcessId $newId -GetListeners $getListeners)){
            throw "$Name started process $newId owns a live port in rehearsal mode; refusing to record PID"
        }
        $newStart=''
        try{$newStart=[string](& $getStartIdentity $newId)}catch{$newStart=''}
        if($null -eq (ConvertTo-RecoveryStartTime $newStart)){
            $newProcess=& $getProcess $newId
            if($null -eq $newProcess){throw "$Name started process $newId exited before PID could be recorded"}
            throw "$Name could not verify start time for new process $newId; refusing to record PID"
        }
        try{
            Write-RecoveryPidFile -Path $PidFile -ProcessId $newId -StartIdentity $newStart
        }catch{
            $null=Stop-RecoveryVerifiedProcess -ProcessId $newId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher -PidFile $PidFile -ExpectedStartIdentity $newStart -Port $Port -RehearsalOwned
            throw "$Name could not record PID: $($_.Exception.Message)"
        }
        $replacedStalePid=($pidBefore.Exists -and (!$pidBefore.Valid -or $pidBefore.Value -ne $newId))
        $launchCheck={
            param($attempt)
            & $testReadiness -ExpectedProcessId $newId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Port $Port -Probe $Probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $requireListener -AllowedListenerAddresses $allowedAddresses -Matcher $ProcessMatcher
        }.GetNewClosure()
        $wait=Wait-RecoveryCondition -Attempts $StartupAttempts -DelayMilliseconds $StartupDelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -Check $launchCheck -Sleep $sleep
        if($wait.Ready){
            $finalStatus='Started'
            if($recovered){$finalStatus='Recovered'}
            return [pscustomobject]@{ Name=$Name; Status=$finalStatus; ProcessId=$newId; Started=$true; Healthy=$true; PidRepaired=$replacedStalePid; Recovered=$recovered; Attempts=$wait.Attempts }
        }
        $cleanup=Stop-RecoveryService -ProcessId $newId -PidFile $PidFile -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher -ExpectedStartIdentity $newStart -Port $Port -RehearsalOwned
        $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){if($wait.Fatal){'health check failed'}else{'startup timeout'}}else{[string]$wait.Detail}
        if(!$cleanup.Gone -or $cleanup.Preserved){
            throw "$Name failed health check ($detail); partial process $newId could not be stopped safely"
        }
        if($wait.Code -eq 'Conflict'){
            throw "$Name failed health check ($detail); stopped its partial process and preserved the other listener"
        }
        throw "$Name failed health check after $($wait.Attempts) attempt(s): $detail"
    }finally{
        if($null -ne $lock){Exit-RecoveryLock -Mutex $lock}
    }
}

function Assert-RecoveryServiceListener {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)][int]$Port,
        [Parameter(Mandatory=$true)][string]$PidFile,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [hashtable]$Adapters=@{},
        [switch]$RequirePidMatch,
        [string[]]$AllowedListenerAddresses=@('127.0.0.1','::1'),
        [scriptblock]$Matcher=$null
    )
    $allowedAddresses=@(Resolve-RecoveryAllowedListenerAddresses -AllowedListenerAddresses $AllowedListenerAddresses)
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $tokens=@($RequiredTokens | Where-Object { $null -ne $_ })
    $listeners=@(& $getListeners $Port | Where-Object { $null -ne $_ })
    $status=Get-RecoveryListenerStatus $listeners -AllowedAddresses $allowedAddresses
    if(!$status.Present){throw "$Name listener on port $Port is not running"}
    if(!$status.ValidLoopback){throw "$Name listener on port $Port is not loopback"}
    if($status.OwnerIds.Count -ne 1){throw "$Name has multiple listener owners on port $Port"}
    $ownerId=[int]$status.OwnerIds[0]
    $owner=& $getProcess $ownerId
    if(-not (Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $Matcher)){
        throw "$Name listener on port $Port is not the managed process"
    }
    if($RequirePidMatch){
        $pidInfo=Read-RecoveryPidFile -Path $PidFile
        if(!$pidInfo.Valid -or $pidInfo.Value -ne $ownerId){
            throw "$Name pid file does not match listener process $ownerId"
        }
    }
    return $ownerId
}

function Test-RecoveryVolumeShape {
    param($Drive,$Disk)
    if($null -eq $Drive -or $null -eq $Disk){return $false}
    if([string]$Drive.FileSystemLabel -cne 'ExtHDD'){return $false}
    if([string]$Drive.FileSystem -ne 'exFAT'){return $false}
    if([string]::IsNullOrEmpty([string]$Drive.UniqueId)){return $false}
    if($null -eq $Drive.Size -or [uint64]$Drive.Size -le 0){return $false}
    if([string]::IsNullOrEmpty([string]$Disk.SerialNumber)){return $false}
    if([string]$Disk.BusType -ne 'USB'){return $false}
    if([string]$Disk.FriendlyName -notlike 'TOSHIBA*'){return $false}
    if([string]$Drive.HealthStatus -ne 'Healthy'){return $false}
    return $true
}

function ConvertTo-RecoveryHexString {
    param([byte[]]$Bytes)
    if($null -eq $Bytes){return ''}
    $builder=New-Object System.Text.StringBuilder
    foreach($value in $Bytes){[void]$builder.Append($value.ToString('X2'))}
    return $builder.ToString()
}

function Get-RecoveryVolumeHash {
    param([Parameter(Mandatory=$true)][string]$UniqueId,[Parameter(Mandatory=$true)][string]$SerialNumber,[Parameter(Mandatory=$true)]$Size)
    $identity=[Text.Encoding]::UTF8.GetBytes([string]$UniqueId+'|'+[string]$SerialNumber+'|'+[string]$Size)
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$digest=$sha.ComputeHash($identity)}finally{$sha.Dispose()}
    return ConvertTo-RecoveryHexString $digest
}

function Test-RecoveryVolumeEnrollment {
    param(
        [AllowNull()][string]$Hash,
        [AllowNull()][string]$ExpectedHash,
        [AllowNull()][string]$Marker,
        [AllowNull()][string]$ExpectedMarker,
        [AllowNull()][string]$LinkType
    )
    if([string]::IsNullOrEmpty($ExpectedHash) -or $ExpectedHash -notmatch '^[0-9A-Fa-f]{64}$'){return $false}
    if([string]::IsNullOrEmpty($ExpectedMarker)){return $false}
    if(![string]::IsNullOrEmpty($LinkType)){return $false}
    if($Hash -cne $ExpectedHash){return $false}
    if($Marker -cne $ExpectedMarker){return $false}
    return $true
}

function ConvertTo-RecoveryWindowsArgument {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if([string]::IsNullOrEmpty($Value)){return '""'}
    if($Value -notmatch '[\s"]'){return $Value}
    $result='"'
    $backslashes=0
    for($index=0;$index -lt $Value.Length;$index++){
        $character=$Value[$index]
        if($character -eq '\'){
            $backslashes++
        }elseif($character -eq '"'){
            if($backslashes -gt 0){$result+=('\' * (($backslashes*2)+1));$backslashes=0}else{$result+='\'}
            $result+='"'
        }else{
            if($backslashes -gt 0){$result+=('\' * $backslashes);$backslashes=0}
            $result+=$character
        }
    }
    if($backslashes -gt 0){$result+=('\' * ($backslashes*2))}
    $result+='"'
    return $result
}

function Test-RecoveryCommandLineSuffix {
    param([AllowNull()][AllowEmptyString()][string]$CommandLine,[AllowNull()][AllowEmptyString()][string]$Suffix)
    if([string]::IsNullOrWhiteSpace($CommandLine) -or [string]::IsNullOrWhiteSpace($Suffix)){return $false}
    $line=$CommandLine.TrimEnd()
    $expected=$Suffix.Trim()
    if($line.Length -lt $expected.Length){return $false}
    if(-not $line.EndsWith($expected,[StringComparison]::OrdinalIgnoreCase)){return $false}
    if($line.Length -eq $expected.Length){return $true}
    $before=$line.Substring(0,$line.Length-$expected.Length)
    return ([char]::IsWhiteSpace($before[$before.Length-1]))
}

function Get-RecoveryDeploymentLaunchIdentity {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Role,
        [string]$EntryRelativePath='dist/apps/manager/main.js'
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){throw 'RepositoryRoot is required'}
    if([string]::IsNullOrWhiteSpace($Role)){throw 'Role is required'}
    if([string]::IsNullOrWhiteSpace($EntryRelativePath)){throw 'EntryRelativePath is required'}
    $root=[IO.Path]::GetFullPath($RepositoryRoot)
    $rootEnd=[IO.Path]::GetPathRoot($root)
    if($root.Length -gt $rootEnd.Length){$root=$root.TrimEnd([char[]]@('\','/'))}
    $root=Get-RecoveryCanonicalPathOrFull $root
    $envFile=Join-Path $root '.env'
    $entryPath=Join-Path $root ($EntryRelativePath.Replace('/','\'))
    $nodePath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'node-v24.24.0-win-x64\node.exe')
    $roleCommand=$Role
    if($Role -ieq 'web-chat'){$roleCommand='web-chat start'}
    $legacyArguments='--env-file=.env '+$EntryRelativePath+' '+$roleCommand
    $launchArguments='--env-file='+(ConvertTo-RecoveryWindowsArgument $envFile)+' '+(ConvertTo-RecoveryWindowsArgument $entryPath)+' '+$roleCommand
    return [pscustomobject]@{
        RepositoryRoot=$root
        Role=$Role
        EntryRelativePath=$EntryRelativePath
        EntryPath=$entryPath
        EnvFile=$envFile
        NodePath=$nodePath
        LaunchArguments=$launchArguments
        LegacyArguments=$legacyArguments
    }
}

function Get-RecoveryDotEnvValue {
    param(
        [Parameter(Mandatory=$true)][string]$Path,
        [Parameter(Mandatory=$true)][string]$Name
    )
    if([string]::IsNullOrWhiteSpace($Name)){return $null}
    if(-not (Test-Path -LiteralPath $Path -PathType Leaf)){return $null}
    try{
        $pattern='^\s*'+[regex]::Escape($Name)+'\s*=\s*(.*)$'
        foreach($line in [IO.File]::ReadAllLines($Path)){
            if($line -match $pattern){
                $value=[string]$Matches[1]
                $value=$value.Trim()
                if($value.Length -ge 2 -and (($value.StartsWith('"') -and $value.EndsWith('"')) -or ($value.StartsWith("'") -and $value.EndsWith("'")))){
                    $value=$value.Substring(1,$value.Length-2)
                }
                return $value
            }
        }
    }catch{return $null}
    return $null
}

function Test-RecoveryWebChatConfigured {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $value=[Environment]::GetEnvironmentVariable('WEB_CHAT_ORIGIN')
    if(-not [string]::IsNullOrWhiteSpace($value)){return $true}
    $dotEnv=Get-RecoveryDotEnvValue -Path (Join-Path $DeploymentRoot '.env') -Name 'WEB_CHAT_ORIGIN'
    return (-not [string]::IsNullOrWhiteSpace($dotEnv))
}

function Test-RecoveryWebChatSupported {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $serverPath=Join-Path (Join-Path (Join-Path $DeploymentRoot 'dist') 'apps') 'manager'
    $serverPath=Join-Path $serverPath 'web-chat-server.js'
    return (Test-Path -LiteralPath $serverPath -PathType Leaf)
}

function Stop-RecoveryDisabledWebChat {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)][string]$PidFile,
        [int]$Port=0,
        [hashtable]$Adapters=@{}
    )
    $identity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $DeploymentRoot -Role 'web-chat'
    $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
    $candidates=@(& $findProcesses $identity.NodePath | Where-Object { $null -ne $_ })
    $launchArguments=[string]$identity.LaunchArguments
    $matcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $launchArguments }).GetNewClosure()
    $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $identity.NodePath -RequiredTokens @($launchArguments) -Matcher $matcher)
    if($matched.Count -eq 0){return [pscustomobject]@{ Status='NotRunning'; ProcessId=$null; Detail=$null }}
    if($matched.Count -gt 1){
        $ids=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$null; Detail=("duplicate managed web-chat processes ("+($ids -join ', ')+")") }
    }
    $processId=[int](Get-RecoveryField $matched[0] 'Id')
    $current=& $getProcess $processId
    if($null -eq $current -or -not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $identity.NodePath -RequiredTokens @($launchArguments) -Matcher $matcher)){
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail='process identity could not be verified' }
    }
    $currentStart=''
    try{$currentStart=[string](& $getStartIdentity $processId)}catch{$currentStart=''}
    if($null -eq (ConvertTo-RecoveryStartTime $currentStart)){
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail='process start time is missing or unparseable' }
    }
    $pidInfo=Read-RecoveryPidFile -Path $PidFile
    if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $processId){
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail='PID file does not match process' }
    }
    $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
    if($null -eq (ConvertTo-RecoveryStartTime $recordedStart)){
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail='PID record start time is missing or unparseable' }
    }
    if(-not (Test-RecoveryStartIdentityEqual $recordedStart $currentStart)){
        return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail='start time does not match PID record' }
    }
    $stop=Stop-RecoveryService -ProcessId $processId -PidFile $PidFile -ExpectedPath $identity.NodePath -RequiredTokens @($launchArguments) -Adapters $Adapters -Matcher $matcher -ExpectedStartIdentity $currentStart -Port $Port
    if($stop.Gone -and -not $stop.Preserved){
        return [pscustomobject]@{ Status='Stopped'; ProcessId=$processId; Detail=$null }
    }
    return [pscustomobject]@{ Status='Preserved'; ProcessId=$processId; Detail=[string]$stop.Detail }
}

function Test-RecoveryKomgaRelayProcess {
    param($Process,[Parameter(Mandatory=$true)][string]$ExpectedNodePath)
    if($null -eq $Process){return $false}
    if(-not (Test-RecoveryProcessIdentity -Process $Process -ExpectedPath $ExpectedNodePath -RequiredTokens @('komga-relay.mjs'))){return $false}
    $commandLine=[string](Get-RecoveryField $Process 'CommandLine')
    if($commandLine -notmatch '(?i)^\s*(?:"[^"]*node\.exe"|\S*node\.exe)\s+(?:"(?:[^"]*[\\/])?scripts[\\/]komga-relay\.mjs"|(?:[^\s"]*[\\/])?scripts[\\/]komga-relay\.mjs)\s*$'){return $false}
    return $true
}

function Get-RecoveryKomgaCompatibleListeners {
    param(
        $Listeners,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess,
        [Parameter(Mandatory=$true)][string]$ExpectedNodePath
    )
    $all=@($Listeners | Where-Object { $null -ne $_ })
    $loopback=@()
    $relay=@()
    foreach($listener in $all){
        $address=[string](Get-RecoveryField $listener 'LocalAddress')
        if(@('127.0.0.1','::1') -contains $address){$loopback+=$listener;continue}
        $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
        $owner=$null
        if($null -ne $ownerRaw){
            $ownerId=0
            if([int]::TryParse([string]$ownerRaw,[ref]$ownerId) -and $ownerId -gt 0){
                try{$owner=& $GetProcess $ownerId}catch{$owner=$null}
            }
        }
        if(Test-RecoveryKomgaRelayProcess -Process $owner -ExpectedNodePath $ExpectedNodePath){$relay+=$listener}else{$loopback+=$listener}
    }
    if($relay.Count -gt 1){return $all}
    return $loopback
}

function Test-RecoveryUnattendedTaskRelayOptIn {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{})
    $root=Get-RecoveryCanonicalPathOrFull $RepositoryRoot
    $getTask=Get-RecoveryAdapter $Adapters 'GetUnattendedStartupTask' {
        param($name)
        try{return Get-ScheduledTask -TaskName $name -ErrorAction Stop}catch{return $null}
    }
    $task=& $getTask 'MediaManager.UnattendedStartup'
    if($null -eq $task){return $false}
    $arguments=[string](Get-RecoveryField $task 'Arguments')
    $actions=Get-RecoveryField $task 'Actions'
    if($null -ne $actions){
        $first=@($actions | Where-Object { $null -ne $_ }) | Select-Object -First 1
        if($null -ne $first){$arguments=[string](Get-RecoveryField $first 'Arguments')}
    }
    if([string]::IsNullOrWhiteSpace($arguments)){return $false}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $arguments)
    $hasScript=$false
    $hasRelay=$false
    $expectedScripts=@((Join-Path (Join-Path $root 'scripts') 'unattended-startup.ps1'))
    $resourceRoot=Get-RecoveryResourceRoot -RepositoryRoot $root
    if(-not (Test-RecoveryPathEqual $resourceRoot $root)){
        $resourceScript=Join-Path (Join-Path $resourceRoot 'scripts') 'unattended-startup.ps1'
        if($expectedScripts -notcontains $resourceScript){$expectedScripts+=$resourceScript}
    }
    foreach($token in $tokens){
        $value=[string]$token
        if($value -ieq '-IncludeKomgaRelay'){$hasRelay=$true;continue}
        if($value -match '(?i)unattended-startup\.ps1$'){
            $candidate=Get-RecoveryCanonicalPathOrFull $value
            foreach($expectedScript in $expectedScripts){
                if(Test-RecoveryPathEqual $candidate $expectedScript){$hasScript=$true}
            }
        }
    }
    return ($hasScript -and $hasRelay)
}

function Test-RecoveryKomgaRelayOptIn {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{})
    $root=Get-RecoveryCanonicalPathOrFull $RepositoryRoot
    $pidFile=Join-Path (Join-Path $root '.runtime') 'komga-relay.pid'
    if(Test-Path -LiteralPath $pidFile -PathType Leaf){return $true}
    if(Test-RecoveryRehearsalMode){return $false}
    return (Test-RecoveryUnattendedTaskRelayOptIn -RepositoryRoot $root -Adapters $Adapters)
}

function Get-RecoveryManagedDependencyDefinitions {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{})
    $root=Get-RecoveryCanonicalPathOrFull $RepositoryRoot
    $definitions=@()
    $definitions+=[pscustomobject]@{ Name='postgres'; Order=10; Required=$true }
    $definitions+=[pscustomobject]@{ Name='redis'; Order=20; Required=$true }
    $indexerConfig=Join-Path (Join-Path $root '.runtime') 'indexer\config.xml'
    if(Test-Path -LiteralPath $indexerConfig -PathType Leaf){
        $definitions+=[pscustomobject]@{ Name='flaresolverr'; Order=30; Required=$true }
        $definitions+=[pscustomobject]@{ Name='prowlarr'; Order=40; Required=$true }
    }
    $definitions+=[pscustomobject]@{ Name='komga'; Order=50; Required=$true }
    $definitions+=[pscustomobject]@{ Name='qbittorrent'; Order=60; Required=$true }
    if(Test-RecoveryKomgaRelayOptIn -RepositoryRoot $root -Adapters $Adapters){
        $definitions+=[pscustomobject]@{ Name='komga-relay'; Order=70; Required=$true }
    }
    return @($definitions | Sort-Object Order)
}

function New-RecoveryDependencyResult {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)][string]$Status,
        $ProcessId=$null,
        [bool]$Started=$false,
        [bool]$Healthy=$true,
        [bool]$PidRepaired=$false,
        [bool]$Recovered=$false,
        [int]$Attempts=0
    )
    return [pscustomobject]@{
        Name=$Name
        Status=$Status
        ProcessId=$ProcessId
        Started=$Started
        Healthy=$Healthy
        PidRepaired=$PidRepaired
        Recovered=$Recovered
        Attempts=$Attempts
    }
}

function Get-RecoveryPostgresExpectedCluster {
    param(
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [AllowNull()][AllowEmptyString()][string]$DataDirectory=$null
    )
    $expectedExe=Get-RecoveryCanonicalPathOrFull $ExpectedPath
    $repoRoot=$null
    $binDir=Split-Path -Parent $expectedExe
    $pgsqlDir=Split-Path -Parent $binDir
    $toolsDir=Split-Path -Parent $pgsqlDir
    if((Split-Path -Leaf $toolsDir) -ieq '.tools'){$repoRoot=Split-Path -Parent $toolsDir}
    if([string]::IsNullOrWhiteSpace($DataDirectory)){
        if([string]::IsNullOrWhiteSpace($repoRoot)){$DataDirectory=$null}else{$DataDirectory=Join-Path (Join-Path $repoRoot '.runtime') 'pg'}
    }
    $canonicalData=$null
    if(-not [string]::IsNullOrWhiteSpace($DataDirectory)){$canonicalData=Get-RecoveryCanonicalPathOrFull $DataDirectory}
    $relativeData=$null
    if(-not [string]::IsNullOrWhiteSpace($repoRoot) -and -not [string]::IsNullOrWhiteSpace($canonicalData)){
        $rootWithSeparator=$repoRoot.TrimEnd([char[]]@('\','/'))+[IO.Path]::DirectorySeparatorChar
        if($canonicalData.StartsWith($rootWithSeparator,[StringComparison]::OrdinalIgnoreCase)){
            $relativeData=$canonicalData.Substring($rootWithSeparator.Length).Replace('\','/').TrimEnd([char[]]@('/'))
        }
    }
    return [pscustomobject]@{
        ExpectedPath=$expectedExe
        DataDirectory=$canonicalData
        RepositoryRoot=$repoRoot
        RelativeDataDirectory=$relativeData
    }
}

function Get-RecoveryPostgresPostmasterRecord {
    param(
        [Parameter(Mandatory=$true)][string]$DataDirectory,
        [hashtable]$Adapters=@{}
    )
    $pidFile=Join-Path $DataDirectory 'postmaster.pid'
    $readPid=Get-RecoveryAdapter $Adapters 'ReadPostgresPostmasterPid' {
        param($path)
        if(-not (Test-Path -LiteralPath $path -PathType Leaf)){return $null}
        try{
            $item=Get-Item -LiteralPath $path -Force -ErrorAction Stop
            if($null -eq $item -or (Test-RecoveryReparseItem $item) -or -not [string]::IsNullOrEmpty((Get-RecoveryItemLinkType $item))){return $null}
            return @([IO.File]::ReadAllLines($path))
        }catch{return $null}
    }
    $lines=@(& $readPid $pidFile)
    if($lines.Count -lt 2){return $null}
    $pidText=([string]$lines[0]).Trim()
    if($pidText -notmatch '^[1-9][0-9]{0,9}$'){return $null}
    $ownerPid=0
    if(-not [int]::TryParse($pidText,[ref]$ownerPid)){return $null}
    $dataText=([string]$lines[1]).Trim()
    if([string]::IsNullOrWhiteSpace($dataText) -or -not [IO.Path]::IsPathRooted($dataText)){return $null}
    $canonicalData=Get-RecoveryCanonicalPathOrFull $dataText
    $port=$null
    $portValid=$false
    if($lines.Count -ge 4){
        $portText=([string]$lines[3]).Trim()
        if($portText -match '^[1-9][0-9]{0,4}$'){
            $portValue=0
            if([int]::TryParse($portText,[ref]$portValue) -and $portValue -ge 1 -and $portValue -le 65535){
                $port=$portValue
                $portValid=$true
            }
        }
    }
    return [pscustomobject]@{ ProcessId=[int]$ownerPid; DataDirectory=$canonicalData; Port=$port; PortValid=$portValid }
}

function Get-RecoveryPostgresCommandDataDirectory {
    param([AllowNull()][AllowEmptyString()][string]$CommandLine)
    if([string]::IsNullOrWhiteSpace($CommandLine)){return $null}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $CommandLine)
    if($tokens.Count -lt 2){return $null}
    $found=@()
    for($index=1;$index -lt $tokens.Count;$index++){
        $token=[string]$tokens[$index]
        if($token -ieq '-D'){
            if(($index+1) -ge $tokens.Count){return $null}
            $found+=[string]$tokens[$index+1]
            $index++
            continue
        }
        if($token -match '^-D(.+)$'){
            $found+=$token.Substring(2)
        }
    }
    if($found.Count -ne 1){return $null}
    return [string]$found[0]
}

function Test-RecoveryPostgresListenerOwnership {
    param(
        $Listeners,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [AllowNull()][AllowEmptyString()][string]$DataDirectory=$null,
        [hashtable]$Adapters=@{}
    )
    $pgPort=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432
    $status=Get-RecoveryListenerStatus -Listeners $Listeners -AllowedAddresses @('127.0.0.1','::1')
    if(-not $status.Present){return [pscustomobject]@{ Present=$false; Valid=$true; OwnerId=$null; Detail='no listener' }}
    if(-not $status.ValidLoopback){return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$null; Detail='listener is not loopback' }}
    if($status.OwnerIds.Count -ne 1){return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$null; Detail='multiple listener owners' }}
    $ownerId=[int]$status.OwnerIds[0]
    $owner=$null
    try{$owner=& $GetProcess $ownerId}catch{$owner=$null}
    if($null -eq $owner){return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='listener owner unavailable' }}
    $expected=Get-RecoveryPostgresExpectedCluster -ExpectedPath $ExpectedPath -DataDirectory $DataDirectory
    if(-not (Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $expected.ExpectedPath)){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='listener is not the managed PostgreSQL executable' }
    }
    if([string]::IsNullOrWhiteSpace($expected.DataDirectory)){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='expected PostgreSQL data directory unavailable' }
    }
    $commandLine=[string](Get-RecoveryField $owner 'CommandLine')
    $commandData=Get-RecoveryPostgresCommandDataDirectory -CommandLine $commandLine
    if([string]::IsNullOrWhiteSpace($commandData)){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='listener command line lacks one managed -D data directory' }
    }
    $dataValue=$commandData.Trim()
    if([IO.Path]::IsPathRooted($dataValue)){
        $canonicalCommandData=$null
        try{$canonicalCommandData=Get-RecoveryCanonicalPath -Path $dataValue}catch{$canonicalCommandData=$null}
        if($null -eq $canonicalCommandData -or -not (Test-RecoveryPathEqual $canonicalCommandData $expected.DataDirectory)){
            return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='listener command line targets another PostgreSQL cluster' }
        }
    }else{
        $normalized=$dataValue.Replace('\','/').TrimEnd([char[]]@('/'))
        while($normalized.StartsWith('./')){$normalized=$normalized.Substring(2)}
        if([string]::IsNullOrWhiteSpace($expected.RelativeDataDirectory) -or [string]::IsNullOrWhiteSpace($normalized) -or $normalized -eq '..' -or $normalized.StartsWith('../') -or -not [string]::Equals($normalized,$expected.RelativeDataDirectory,[StringComparison]::OrdinalIgnoreCase)){
            return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='listener command line targets another relative PostgreSQL cluster path' }
        }
    }
    $postmaster=Get-RecoveryPostgresPostmasterRecord -DataDirectory $expected.DataDirectory -Adapters $Adapters
    if($null -eq $postmaster){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='postmaster.pid missing or invalid for expected PostgreSQL cluster' }
    }
    if([int]$postmaster.ProcessId -ne $ownerId){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='postmaster.pid PID does not match listener owner' }
    }
    if(-not (Test-RecoveryPathEqual $postmaster.DataDirectory $expected.DataDirectory)){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='postmaster.pid data directory does not match expected cluster' }
    }
    if(-not [bool]$postmaster.PortValid -or $null -eq $postmaster.Port){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail='postmaster.pid port is missing or invalid' }
    }
    if([int]$postmaster.Port -ne $pgPort){
        return [pscustomobject]@{ Present=$true; Valid=$false; OwnerId=$ownerId; Detail="postmaster.pid port does not match $pgPort" }
    }
    return [pscustomobject]@{ Present=$true; Valid=$true; OwnerId=$ownerId; Detail=$null }
}

function Test-RecoveryPostgresReady {
    param(
        [Parameter(Mandatory=$true)][string]$PgCtl,
        [Parameter(Mandatory=$true)][string]$Psql,
        [Parameter(Mandatory=$true)][string]$DataDirectory
    )
    try{
        & $PgCtl -D $DataDirectory status *> $null
        if($LASTEXITCODE -ne 0){return $false}
        $pgPort=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432
        & $Psql -h 127.0.0.1 -p $pgPort -U manager -d postgres -w -c 'SELECT 1' *> $null
        return ($LASTEXITCODE -eq 0)
    }catch{return $false}
}

function Invoke-RecoveryPostgresDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $dataDirectory=Join-Path (Join-Path $root '.runtime') 'pg'
    $logPath=Join-Path (Join-Path $root '.runtime') 'postgres.log'
    $pgCtl=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'pgsql') 'bin\pg_ctl.exe')
    $psql=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'pgsql') 'bin\psql.exe')
    $postgresExe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'pgsql') 'bin\postgres.exe')
    if(-not (Test-Path -LiteralPath (Join-Path $dataDirectory 'PG_VERSION') -PathType Leaf)){throw 'PostgreSQL data directory missing; use normal startup'}
    if(-not (Test-Path -LiteralPath $pgCtl -PathType Leaf) -or -not (Test-Path -LiteralPath $psql -PathType Leaf)){throw 'Bundled PostgreSQL tools missing'}
    $password=Get-RecoveryDotEnvValue -Path (Join-Path $root '.env') -Name 'PGPASSWORD'
    if([string]::IsNullOrEmpty($password)){throw 'PostgreSQL credentials unavailable'}
    $env:PGPASSWORD=$password
    $context=[pscustomobject]@{ Root=$root; PgCtl=$pgCtl; Psql=$psql; PostgresExe=$postgresExe; DataDirectory=$dataDirectory; LogPath=$logPath }
    $pgPort=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $listeners=@(& $getListeners $pgPort | Where-Object { $null -ne $_ })
    $listenerCheck=Test-RecoveryPostgresListenerOwnership -Listeners $listeners -GetProcess $getProcess -ExpectedPath $postgresExe -DataDirectory $dataDirectory -Adapters $Adapters
    if($listenerCheck.Present -and -not $listenerCheck.Valid){
        throw "PostgreSQL port $pgPort listener is unverified ($($listenerCheck.Detail)); preserving existing listener"
    }
    $testReady=Get-RecoveryAdapter $Adapters 'TestPostgresReady' { param($ctx) return (Test-RecoveryPostgresReady -PgCtl $ctx.PgCtl -Psql $ctx.Psql -DataDirectory $ctx.DataDirectory) }
    if(& $testReady $context){return (New-RecoveryDependencyResult -Name 'postgres' -Status 'Adopted' -ProcessId $listenerCheck.OwnerId -Started $false -Healthy $true)}
    if($CheckOnly){throw 'PostgreSQL unavailable; start would be required'}
    if($listeners.Count -gt 0){throw "PostgreSQL listener on port $pgPort is present but not verified healthy; preserving existing process"}
    $startPostgres=Get-RecoveryAdapter $Adapters 'StartPostgres' {
        param($ctx)
        $pgArgs='-D '+(ConvertTo-RecoveryWindowsArgument $ctx.DataDirectory)+' -l '+(ConvertTo-RecoveryWindowsArgument $ctx.LogPath)+' -w start'
        $null=Start-RecoveryDetachedProcess -FilePath $ctx.PgCtl -Arguments $pgArgs -WorkingDirectory $ctx.Root
        return $true
    }
    & $startPostgres $context
    $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
    $waitCheck={ param($attempt) & $testReady $context }.GetNewClosure()
    $wait=Wait-RecoveryCondition -Attempts 10 -DelayMilliseconds 500 -Check $waitCheck -Sleep $sleep
    if(-not $wait.Ready){throw 'PostgreSQL unavailable'}
    $listeners=@(& $getListeners $pgPort | Where-Object { $null -ne $_ })
    $listenerCheck=Test-RecoveryPostgresListenerOwnership -Listeners $listeners -GetProcess $getProcess -ExpectedPath $postgresExe -DataDirectory $dataDirectory -Adapters $Adapters
    if($listenerCheck.Present -and -not $listenerCheck.Valid){
        throw "PostgreSQL port $pgPort listener is unverified ($($listenerCheck.Detail)); preserving existing listener"
    }
    return (New-RecoveryDependencyResult -Name 'postgres' -Status 'Started' -ProcessId $listenerCheck.OwnerId -Started $true -Healthy $true -Attempts $wait.Attempts)
}

function Invoke-RecoveryRedisDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $runtime=Join-Path $root '.runtime'
    $queueDirectory=Join-Path $runtime 'queue'
    $localConfig=Join-Path $queueDirectory 'local.conf'
    $pidFile=Join-Path $runtime 'redis.pid'
    $memurai=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'redis') 'Memurai\memurai.exe')
    $cli=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'redis') 'Memurai\memurai-cli.exe')
    if(-not (Test-Path -LiteralPath $memurai -PathType Leaf) -or -not (Test-Path -LiteralPath $cli -PathType Leaf)){throw 'Bundled Redis/Memurai tools missing'}
    if(-not (Test-Path -LiteralPath $localConfig -PathType Leaf)){throw 'Redis configuration missing; use normal startup'}
    $password=Get-RecoveryDotEnvValue -Path (Join-Path $root '.env') -Name 'REDIS_PASSWORD'
    if([string]::IsNullOrEmpty($password)){throw 'Redis credentials unavailable'}
    $env:REDISCLI_AUTH=$password
    $redisPort=Get-RecoveryRehearsalPort -Name 'REDIS_PORT' -Default 16379
    $startRedis={
        Start-RecoveryDetachedProcess -FilePath $memurai -Arguments 'local.conf' -WorkingDirectory $queueDirectory
    }.GetNewClosure()
    $probe={
        try{
            $output=@(& $cli -p $redisPort ping 2>$null)
            if($LASTEXITCODE -ne 0){return $false}
            return (($output -join ' ').Trim() -eq 'PONG')
        }catch{return $false}
    }.GetNewClosure()
    $result=Start-RecoveryService -Name 'redis' -Port $redisPort -ExpectedPath $memurai -RequiredTokens @('local.conf') -PidFile $pidFile -Start $startRedis -Probe $probe -StartupAttempts 15 -StartupDelayMilliseconds 500 -Adapters $Adapters -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryFlareSolverrDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path (Join-Path $root '.tools') 'FlareSolverr') 'flaresolverr\flaresolverr.exe')
    if(-not (Test-Path -LiteralPath $exe -PathType Leaf)){throw 'Bundled FlareSolverr missing; use normal startup'}
    $folder=Join-Path $root '.runtime\flaresolverr'
    if(-not $CheckOnly -and -not (Test-Path -LiteralPath $folder -PathType Container)){New-Item -ItemType Directory -Path $folder -Force | Out-Null}
    $pidFile=Join-Path $folder 'flaresolverr.pid'
    $outputLog=Join-Path $folder 'flaresolverr.log'
    $errorLog=Join-Path $folder 'flaresolverr-error.log'
    $workingDirectory=Split-Path -Parent $exe
    $flarePort=Get-RecoveryRehearsalPort -Name 'FLARE_PORT' -Default 8191
    $start={
        Start-RecoveryDetachedProcess -FilePath $exe -WorkingDirectory $workingDirectory -Environment @{HOST='127.0.0.1';PORT=[string]$flarePort;LOG_LEVEL='info'} -StandardOutputPath $outputLog -StandardErrorPath $errorLog
    }.GetNewClosure()
    $probe={
        try{
            $body=@{cmd='sessions.list'} | ConvertTo-Json
            $info=Invoke-RestMethod "http://127.0.0.1:$flarePort/v1" -Method Post -ContentType 'application/json' -Body $body -NoProxy -TimeoutSec 3
            if($info.status -eq 'ok'){return $true}
            return @{Status='Retry';Detail='FlareSolverr unavailable'}
        }catch{return $false}
    }.GetNewClosure()
    $result=Start-RecoveryService -Name 'flaresolverr' -Port $flarePort -ExpectedPath $exe -RequiredTokens @() -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 60 -StartupDelayMilliseconds 800 -Adapters $Adapters -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryProwlarrDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $root
    $folder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'indexer'
    $cfg=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'indexer\config.xml'
    $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'Prowlarr\Prowlarr.Console.exe')
    if(-not (Test-Path -LiteralPath $exe -PathType Leaf)){throw 'Bundled Prowlarr missing; use normal startup'}
    if(-not (Test-Path -LiteralPath $cfg -PathType Leaf)){throw 'Prowlarr configuration missing; use normal startup'}
    $xml=([xml](Get-Content -Raw -LiteralPath $cfg)).Config
    if($xml.BindAddress -ne '127.0.0.1' -or $xml.Port -ne '9696' -or $xml.ApiKey -notmatch '^[a-f0-9]{32}$' -or $xml.AuthenticationMethod -ne 'Forms' -or $xml.AuthenticationRequired -ne 'Enabled'){throw 'Check private indexer settings'}
    $pidFile=Join-Path $folder 'profile.pid'
    $outputLog=Join-Path $folder 'stdout.log'
    $errorLog=Join-Path $folder 'stderr.log'
    $workingDirectory=Split-Path -Parent $exe
    $start={
        Start-RecoveryDetachedProcess -FilePath $exe -Arguments ('-nobrowser -data="'+$folder+'"') -WorkingDirectory $workingDirectory -StandardOutputPath $outputLog -StandardErrorPath $errorLog
    }.GetNewClosure()
    $apiKey=[string]$xml.ApiKey
    $headers=@{'X-Api-Key'=$apiKey}
    $prowlarrPort=Get-RecoveryRehearsalPort -Name 'PROWLARR_PORT' -Default 9696
    $defaultProbe={
        try{
            $info=Invoke-RestMethod "http://127.0.0.1:$prowlarrPort/api/v1/system/status" -Headers $headers -TimeoutSec 3 -NoProxy
            if([string]$info.appData -notmatch '[\\/]\.runtime[\\/]indexer$'){return @{Status='Fatal';Detail='Prowlarr profile mismatch'}}
            if(!$info.version){return @{Status='Retry';Detail='Prowlarr status unavailable'}}
            return $true
        }catch{return $false}
    }.GetNewClosure()
    $probe=Get-RecoveryAdapter $Adapters 'TestProwlarrProbe' $defaultProbe
    $result=Start-RecoveryService -Name 'prowlarr' -Port $prowlarrPort -ExpectedPath $exe -RequiredTokens @('-nobrowser', $folder) -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 45 -StartupDelayMilliseconds 800 -Adapters $Adapters -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryKomgaDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $java=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'java\bin\java.exe')
    $jar=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'komga.jar')
    if(-not (Test-Path -LiteralPath $java -PathType Leaf) -or -not (Test-Path -LiteralPath $jar -PathType Leaf)){throw 'Bundled Komga tools missing; use normal startup'}
    $runtime=Join-Path $root '.runtime\komga'
    if(-not $CheckOnly -and -not (Test-Path -LiteralPath $runtime -PathType Container)){New-Item -ItemType Directory -Path $runtime -Force | Out-Null}
    $pidFile=Join-Path $root '.runtime\komga.pid'
    $outputLog=Join-Path $root '.runtime\komga.log'
    $errorLog=Join-Path $root '.runtime\komga-error.log'
    $komgaPort=Get-RecoveryRehearsalPort -Name 'KOMGA_PORT' -Default 25601
    $start={
        Start-RecoveryDetachedProcess -FilePath $java -Arguments ("-Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=$komgaPort --komga.config-dir=. --komga.libraries-scan-cron=- --komga.check-new-version=false") -WorkingDirectory $runtime -StandardOutputPath $outputLog -StandardErrorPath $errorLog
    }.GetNewClosure()
    $probe={ Test-RecoveryHttpStatus -Url "http://127.0.0.1:$komgaPort/api/v1/claim" -AllowedStatusCodes @(200) -TimeoutSeconds 3 }
    $nodePath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'node-v24.24.0-win-x64\node.exe')
    $baseGetListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $baseGetProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $listenerAdapter={
        param($port)
        $all=@(& $baseGetListeners $port | Where-Object { $null -ne $_ })
        return @(Get-RecoveryKomgaCompatibleListeners -Listeners $all -GetProcess $baseGetProcess -ExpectedNodePath $nodePath)
    }.GetNewClosure()
    $komgaAdapters=@{}
    foreach($key in $Adapters.Keys){$komgaAdapters[$key]=$Adapters[$key]}
    $komgaAdapters['GetListeners']=$listenerAdapter
    $result=Start-RecoveryService -Name 'komga' -Port $komgaPort -ExpectedPath $java -RequiredTokens @('komga.jar',"--server.port=$komgaPort",'--server.address=127.0.0.1') -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 60 -StartupDelayMilliseconds 1000 -Adapters $komgaAdapters -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryQbittorrentDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $root
    $folder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent'
    $config=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent\qBittorrent\config'
    $ini=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent\qBittorrent\config\qBittorrent.ini'
    $pwFile=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent\password'
    $resolveExe=Get-RecoveryAdapter $Adapters 'ResolveQbittorrentExecutable' {
        if((Test-RecoveryRehearsalMode) -and -not [string]::IsNullOrWhiteSpace([string]$env:MM_REHEARSAL_QBITTORRENT_EXE)){
            $rehearsalExe=[string]$env:MM_REHEARSAL_QBITTORRENT_EXE
            if(-not (Test-Path -LiteralPath $rehearsalExe -PathType Leaf)){throw 'Rehearsal qBittorrent stub missing'}
            return (Get-RecoveryCanonicalPath -Path $rehearsalExe)
        }
        $candidate='C:\Program Files\qBittorrent\qbittorrent.exe'
        if(-not (Test-Path -LiteralPath $candidate -PathType Leaf)){throw 'qBittorrent not installed'}
        if((Get-Item -LiteralPath $candidate).VersionInfo.FileVersion -ne 'v5.0.3'){throw 'Revalidate qBittorrent settings for this version'}
        return (Get-RecoveryCanonicalPath -Path $candidate)
    }
    $exe=[string](& $resolveExe)
    if([string]::IsNullOrWhiteSpace($exe)){throw 'qBittorrent executable unavailable'}
    if(-not (Test-Path -LiteralPath $ini -PathType Leaf) -or -not (Test-Path -LiteralPath $pwFile -PathType Leaf)){throw 'qBittorrent profile missing; use normal startup'}
    $pidFile=Join-Path $folder 'qbittorrent.pid'
    $password=(Get-Content -Raw -LiteralPath $pwFile).Trim()
    if([string]::IsNullOrEmpty($password)){throw 'qBittorrent profile credentials unavailable'}
    $qbitPort=Get-RecoveryRehearsalPort -Name 'QBIT_PORT' -Default 8081
    $origin="http://127.0.0.1:$qbitPort"
    $headers=@{Origin=$origin;Referer="$origin/"}
    $defaultProbe={
        try{
            $ok=Invoke-RestMethod "$origin/api/v2/auth/login" -Method Post -Body @{username='media-manager';password=$password} -Headers $headers -SessionVariable probeAuth -NoProxy -TimeoutSec 5
            if($ok -ne 'Ok.'){return @{Status='Retry';Detail='qBittorrent authentication failed'}}
            $prefs=Invoke-RestMethod "$origin/api/v2/app/preferences" -Headers $headers -WebSession $probeAuth -NoProxy -TimeoutSec 5
            $save=[IO.Path]::GetFullPath($prefs.save_path).TrimEnd('\')
            if($prefs.autorun_enabled -or $save -ne 'D:\MediaManager\Downloads\Incomplete'){return @{Status='Fatal';Detail='Unexpected qBittorrent settings'}}
            return $true
        }catch{return $false}
    }.GetNewClosure()
    $probe=Get-RecoveryAdapter $Adapters 'TestQbittorrentProbe' $defaultProbe
    $start={
        Start-RecoveryDetachedProcess -FilePath $exe -Arguments ('--profile="'+$folder+'" --no-splash --confirm-legal-notice') -WorkingDirectory $root
    }.GetNewClosure()
    $result=Start-RecoveryService -Name 'qbittorrent' -Port $qbitPort -ExpectedPath $exe -RequiredTokens @('--profile=', $folder, '--confirm-legal-notice') -PidFile $pidFile -Start $start -Probe $probe -StartupAttempts 40 -StartupDelayMilliseconds 600 -Adapters $Adapters -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryKomgaRelayDependency {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[hashtable]$Adapters=@{},[switch]$CheckOnly)
    $root=Get-RecoveryCanonicalPath -Path $RepositoryRoot
    $nodePath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'node-v24.24.0-win-x64\node.exe')
    $scriptPath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root 'scripts') 'komga-relay.mjs')
    if(-not (Test-Path -LiteralPath $nodePath -PathType Leaf)){throw 'Bundled Node.js missing; use normal startup'}
    if(-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)){throw 'Komga relay script missing'}
    $targetProbe=Get-RecoveryAdapter $Adapters 'TestRelayTarget' {
        param()
        return (Test-RecoveryHttpStatus -Url 'http://127.0.0.1:25601/api/v1/claim' -AllowedStatusCodes @(200) -TimeoutSeconds 2)
    }
    $targetReady=$false
    try{$targetReady=& $targetProbe}catch{$targetReady=$false}
    if(-not $targetReady){throw 'Komga loopback target is not ready; preserving relay until Komga is healthy'}
    $runtime=Join-Path $root '.runtime'
    if(-not $CheckOnly -and -not (Test-Path -LiteralPath $runtime -PathType Container)){New-Item -ItemType Directory -Path $runtime -Force | Out-Null}
    $pidFile=Join-Path $runtime 'komga-relay.pid'
    $outputLog=Join-Path $runtime 'komga-relay.log'
    $errorLog=Join-Path $runtime 'komga-relay-error.log'
    $start={
        Start-RecoveryDetachedProcess -FilePath $nodePath -Arguments ('"'+$scriptPath+'"') -WorkingDirectory $root -StandardOutputPath $outputLog -StandardErrorPath $errorLog
    }.GetNewClosure()
    $baseGetListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $relayListeners={
        param($port)
        $all=@(& $baseGetListeners $port | Where-Object { $null -ne $_ })
        $forwarded=@()
        foreach($listener in $all){
            $address=[string](Get-RecoveryField $listener 'LocalAddress')
            if($address -eq '127.0.0.1' -or $address -eq '::1'){continue}
            $forwarded+=$listener
        }
        return $forwarded
    }.GetNewClosure()
    $relayAdapters=@{}
    foreach($key in $Adapters.Keys){$relayAdapters[$key]=$Adapters[$key]}
    $relayAdapters['GetListeners']=$relayListeners
    $matcher=({ param($Process) Test-RecoveryKomgaRelayProcess -Process $Process -ExpectedNodePath $nodePath }).GetNewClosure()
    $result=Start-RecoveryService -Name 'komga-relay' -Port 25601 -ExpectedPath $nodePath -RequiredTokens @('komga-relay.mjs') -PidFile $pidFile -Start $start -StartupAttempts 15 -StartupDelayMilliseconds 400 -Adapters $relayAdapters -AllowedListenerAddresses @('192.168.1.108') -ProcessMatcher $matcher -CheckOnly:$CheckOnly
    return $result
}

function Invoke-RecoveryManagedDependency {
    param(
        [Parameter(Mandatory=$true)]$Definition,
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{},
        [switch]$CheckOnly
    )
    $name=[string](Get-RecoveryField $Definition 'Name')
    switch($name){
        'postgres' { return (Invoke-RecoveryPostgresDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'redis' { return (Invoke-RecoveryRedisDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'flaresolverr' { return (Invoke-RecoveryFlareSolverrDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'prowlarr' { return (Invoke-RecoveryProwlarrDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'komga' { return (Invoke-RecoveryKomgaDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'qbittorrent' { return (Invoke-RecoveryQbittorrentDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        'komga-relay' { return (Invoke-RecoveryKomgaRelayDependency -RepositoryRoot $RepositoryRoot -Adapters $Adapters -CheckOnly:$CheckOnly) }
        default { throw "Unknown managed dependency: $name" }
    }
}

# Fail closed before any script that loads this library starts, stops or writes anything.
$null=Test-RecoveryRehearsalMode

# Shared, side-effect-free-by-default helpers for restart-safe local service startup.
# Dot-source this file; it defines functions only and does not touch services or files.
# Production adapters use Windows process/listener cmdlets. Tests inject synthetic adapters.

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
        return [pscustomobject]@{ Exists=$false; Valid=$false; Value=$null }
    }
    try{$text=[IO.File]::ReadAllText($Path)}catch{
        return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null }
    }
    $processId=ConvertFrom-RecoveryPidText $text
    if($null -eq $processId){
        return [pscustomobject]@{ Exists=$true; Valid=$false; Value=$null }
    }
    return [pscustomobject]@{ Exists=$true; Valid=$true; Value=[int]$processId }
}

function Write-RecoveryPidFile {
    param([Parameter(Mandatory=$true)][string]$Path,[Parameter(Mandatory=$true)][int]$ProcessId)
    $directory=[IO.Path]::GetDirectoryName($Path)
    if([string]::IsNullOrEmpty($directory)){$directory='.'}
    if(!(Test-Path -LiteralPath $directory -PathType Container)){
        throw "PID directory missing for $Path"
    }
    $temp=Join-Path $directory ('.'+[IO.Path]::GetFileName($Path)+'.'+[guid]::NewGuid().ToString('N')+'.tmp')
    try{
        [IO.File]::WriteAllText($temp,([string]$ProcessId)+[Environment]::NewLine,[Text.Encoding]::ASCII)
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

function Get-RecoveryDeploymentRoleConflict {
    param(
        $Candidates,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [Parameter(Mandatory=$true)][string]$EntryPath,
        [Parameter(Mandatory=$true)][string]$Role,
        [Parameter(Mandatory=$true)][string]$LaunchArguments,
        [Parameter(Mandatory=$true)][string]$LegacyArguments
    )
    foreach($candidate in @($Candidates | Where-Object { $null -ne $_ })){
        $commandLine=[string](Get-RecoveryField $candidate 'CommandLine')
        if([string]::IsNullOrWhiteSpace($commandLine)){continue}
        $candidateId=[int](Get-RecoveryField $candidate 'Id')
        $candidatePath=[string](Get-RecoveryField $candidate 'Path')
        if([string]::IsNullOrWhiteSpace($candidatePath)){$candidatePath=[string](Get-RecoveryField $candidate 'ExecutablePath')}
        if(Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LegacyArguments){
            return [pscustomobject]@{
                Code='Legacy'
                ProcessId=$candidateId
                Role=$Role
                Message=("legacy relative-entry process $candidateId cannot be proven for this deployment root; run -Transition during maintenance before resuming supervision")
            }
        }
        $tokens=@(Get-RecoveryCommandLineTokens -Text $commandLine)
        $hasRole=$false
        $hasAnyEntry=$false
        $hasOwnEntry=$false
        foreach($token in $tokens){
            $value=[string]$token
            if($value -ieq $Role){$hasRole=$true}
            if(Test-RecoveryPathEqual $value $EntryPath){$hasOwnEntry=$true;$hasAnyEntry=$true;continue}
            $normalized=$value.Replace('\','/')
            if($normalized -match '(^|/)dist/apps/manager/main\.js$'){$hasAnyEntry=$true}
        }
        if(-not ($hasRole -and $hasAnyEntry)){continue}
        if(Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LaunchArguments){
            if(-not (Test-RecoveryPathEqual $candidatePath $ExpectedPath)){
                return [pscustomobject]@{
                    Code='DifferentExecutable'
                    ProcessId=$candidateId
                    Role=$Role
                    Message=("process $candidateId runs the deployment entry with a different executable; preserving it")
                }
            }
            continue
        }
        if($hasOwnEntry){
            return [pscustomobject]@{
                Code='Ambiguous'
                ProcessId=$candidateId
                Role=$Role
                Message=("process $candidateId has ambiguous deployment arguments; preserving it")
            }
        }
        return [pscustomobject]@{
            Code='ConflictingRoot'
            ProcessId=$candidateId
            Role=$Role
            Message=("process $candidateId runs $Role for a conflicting deployment root or arguments; preserving it")
        }
    }
    return $null
}

function Test-RecoveryProcessIdentity {
    param($Process,[AllowNull()][AllowEmptyString()][string]$ExpectedPath,[string[]]$RequiredTokens=@(),[scriptblock]$Matcher=$null)
    if($null -eq $Process){return $false}
    $actualPath=Get-RecoveryField $Process 'Path'
    if([string]::IsNullOrWhiteSpace([string]$actualPath)){ $actualPath=Get-RecoveryField $Process 'ExecutablePath' }
    if(!(Test-RecoveryPathEqual ([string]$actualPath) $ExpectedPath)){return $false}
    $commandLine=Get-RecoveryField $Process 'CommandLine'
    if($null -ne $RequiredTokens -and $RequiredTokens.Count -gt 0){
        if([string]::IsNullOrWhiteSpace([string]$commandLine)){return $false}
        foreach($token in $RequiredTokens){
            if([string]::IsNullOrEmpty($token)){return $false}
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
    return [pscustomobject]@{ Id=[int]$item.ProcessId; Path=$item.ExecutablePath; CommandLine=$item.CommandLine }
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
    if($null -eq $current -or -not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        return @{Status='Fatal';Code='ProcessGone';Detail="process $ExpectedProcessId exited or changed identity"}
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

function Stop-RecoveryVerifiedProcess {
    param(
        [Parameter(Mandatory=$true)][int]$ProcessId,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [string[]]$RequiredTokens=@(),
        [hashtable]$Adapters=@{},
        [int]$WaitAttempts=10,
        [int]$WaitDelayMilliseconds=200,
        [scriptblock]$Matcher=$null
    )
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $stopProcess=Get-RecoveryAdapter $Adapters 'StopProcess' ${function:Stop-RecoveryNativeProcess}
    $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
    $current=& $getProcess $ProcessId
    if($null -eq $current){
        return [pscustomobject]@{ Stopped=$false; Gone=$true; Preserved=$false; Detail='process not running' }
    }
    if(-not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Matcher $Matcher)){
        return [pscustomobject]@{ Stopped=$false; Gone=$true; Preserved=$true; Detail='identity mismatch; preserved process' }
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
        [scriptblock]$Matcher=$null
    )
    $result=Stop-RecoveryVerifiedProcess -ProcessId $ProcessId -ExpectedPath $ExpectedPath -RequiredTokens $RequiredTokens -Adapters $Adapters -WaitAttempts $WaitAttempts -WaitDelayMilliseconds $WaitDelayMilliseconds -Matcher $Matcher
    if($result.Gone -and ![string]::IsNullOrEmpty($PidFile)){
        Remove-RecoveryPidFileIfMatch -Path $PidFile -ProcessId $ProcessId
    }
    return $result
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
        [scriptblock]$ProcessMatcher=$null
    )
    if($StartupAttempts -lt 1 -or $StartupDelayMilliseconds -lt 0 -or $StopAttempts -lt 1 -or $StopDelayMilliseconds -lt 0){
        throw 'Invalid bounded retry settings'
    }
    if($ConsecutiveSuccesses -lt 1 -or $ConsecutiveSuccesses -gt $StartupAttempts){
        throw 'Invalid consecutive success settings'
    }
    $allowedAddresses=@(Resolve-RecoveryAllowedListenerAddresses -AllowedListenerAddresses $AllowedListenerAddresses)
    $lock=Enter-RecoveryLock -Name $Name
    if($null -eq $lock){throw "$Name startup is already in progress"}
    try{
        $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
        $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
        $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
        $stopProcess=Get-RecoveryAdapter $Adapters 'StopProcess' ${function:Stop-RecoveryNativeProcess}
        $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
        $testReadiness=${function:Test-RecoveryServiceReadiness}
        $tokens=@($RequiredTokens | Where-Object { $null -ne $_ })
        $requireListener=($Port -gt 0)

        if($requireListener){
            $listeners=@(& $getListeners $Port | Where-Object { $null -ne $_ })
            $listenerStatus=Get-RecoveryListenerStatus $listeners -AllowedAddresses $allowedAddresses
            if($listenerStatus.Present){
                if(!$listenerStatus.ValidLoopback){throw "$Name listener on port $Port is not loopback; preserving existing listener"}
                if($listenerStatus.OwnerIds.Count -ne 1){throw "$Name has multiple listener owners on port $Port; preserving existing processes"}
                $ownerId=[int]$listenerStatus.OwnerIds[0]
                $owner=& $getProcess $ownerId
                if($null -eq $owner){throw "$Name listener on port $Port is owned by unavailable process $ownerId; preserving existing listener"}
                if(-not (Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)){
                    throw "$Name port $Port is owned by another process; preserving existing listener"
                }
                $candidates=@(& $findProcesses $ExpectedPath | Where-Object { $null -ne $_ })
                $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)
                $duplicates=@($matched | Where-Object { [int](Get-RecoveryField $_ 'Id') -ne $ownerId })
                if($duplicates.Count -gt 0){
                    $ids=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
                    throw "$Name has duplicate managed processes ($($ids -join ', ')); preserving existing processes"
                }
                $existingCheck={
                    param($attempt)
                    & $testReadiness -ExpectedProcessId $ownerId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Port $Port -Probe $Probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $requireListener -AllowedListenerAddresses $allowedAddresses -Matcher $ProcessMatcher
                }.GetNewClosure()
                $wait=Wait-RecoveryCondition -Attempts $StartupAttempts -DelayMilliseconds $StartupDelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -Check $existingCheck -Sleep $sleep
                if(!$wait.Ready){
                    $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){'not ready'}else{[string]$wait.Detail}
                    throw "$Name existing process $ownerId failed health check ($detail); preserving existing process"
                }
                $pidInfo=Read-RecoveryPidFile -Path $PidFile
                $repaired=$false
                if(!$pidInfo.Valid -or $pidInfo.Value -ne $ownerId){
                    Write-RecoveryPidFile -Path $PidFile -ProcessId $ownerId
                    $repaired=$true
                }
                return [pscustomobject]@{ Name=$Name; Status='Adopted'; ProcessId=$ownerId; Started=$false; Healthy=$true; PidRepaired=$repaired; Recovered=$false; Attempts=$wait.Attempts }
            }
        }

        $candidates=@(& $findProcesses $ExpectedPath | Where-Object { $null -ne $_ })
        $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $ProcessMatcher)
        if($matched.Count -gt 1){
            $ids=@($matched | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
            throw "$Name has duplicate managed processes ($($ids -join ', ')); preserving existing processes"
        }
        $recovered=$false
        if($matched.Count -eq 1){
            $existingId=[int](Get-RecoveryField $matched[0] 'Id')
            $orphanCheck={
                param($attempt)
                & $testReadiness -ExpectedProcessId $existingId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Port $Port -Probe $Probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $requireListener -AllowedListenerAddresses $allowedAddresses -Matcher $ProcessMatcher
            }.GetNewClosure()
            $wait=Wait-RecoveryCondition -Attempts $StartupAttempts -DelayMilliseconds $StartupDelayMilliseconds -ConsecutiveSuccesses $ConsecutiveSuccesses -Check $orphanCheck -Sleep $sleep
            if($wait.Ready){
                $pidInfo=Read-RecoveryPidFile -Path $PidFile
                $repaired=$false
                if(!$pidInfo.Valid -or $pidInfo.Value -ne $existingId){
                    Write-RecoveryPidFile -Path $PidFile -ProcessId $existingId
                    $repaired=$true
                }
                return [pscustomobject]@{ Name=$Name; Status='Adopted'; ProcessId=$existingId; Started=$false; Healthy=$true; PidRepaired=$repaired; Recovered=$false; Attempts=$wait.Attempts }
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
                    $stopResult=Stop-RecoveryService -ProcessId $existingId -PidFile $PidFile -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher
                    if(!$stopResult.Gone){
                        throw "$Name unhealthy managed process $existingId could not be stopped safely; preserving existing process"
                    }
                    $recovered=$true
                }
            }
        }

        $pidBefore=Read-RecoveryPidFile -Path $PidFile
        $startedProcess=$null
        try{$startedProcess=& $Start}catch{throw "$Name failed to start: $($_.Exception.Message)"}
        $newIdRaw=Get-RecoveryField $startedProcess 'Id'
        if($null -eq $newIdRaw){throw "$Name start did not return a process"}
        $newId=[int]$newIdRaw
        if($newId -lt 1){throw "$Name start returned an invalid process id"}
        try{
            Write-RecoveryPidFile -Path $PidFile -ProcessId $newId
        }catch{
            $null=Stop-RecoveryVerifiedProcess -ProcessId $newId -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher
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
        $cleanup=Stop-RecoveryService -ProcessId $newId -PidFile $PidFile -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Adapters $Adapters -WaitAttempts $StopAttempts -WaitDelayMilliseconds $StopDelayMilliseconds -Matcher $ProcessMatcher
        $detail=if([string]::IsNullOrEmpty([string]$wait.Detail)){if($wait.Fatal){'health check failed'}else{'startup timeout'}}else{[string]$wait.Detail}
        if(!$cleanup.Gone){
            throw "$Name failed health check ($detail); partial process $newId could not be stopped safely"
        }
        if($wait.Code -eq 'Conflict'){
            throw "$Name failed health check ($detail); stopped its partial process and preserved the other listener"
        }
        throw "$Name failed health check after $($wait.Attempts) attempt(s): $detail"
    }finally{
        Exit-RecoveryLock -Mutex $lock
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
    $legacyArguments='--env-file=.env '+$EntryRelativePath+' '+$Role
    $launchArguments='--env-file='+(ConvertTo-RecoveryWindowsArgument $envFile)+' '+(ConvertTo-RecoveryWindowsArgument $entryPath)+' '+$Role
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

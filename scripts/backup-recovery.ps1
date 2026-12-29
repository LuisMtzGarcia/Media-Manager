# Private PostgreSQL backup and disposable restore-verification helpers.
# Dot-source this file; it defines functions only and does not touch a database, file or service.
# The operator CLI scripts/backup.ps1 calls these functions only on explicit -Action.
# Production adapters use bundled PostgreSQL tools, exclusive streams and Windows volume cmdlets.
# Offline tests replace the low-level functions with in-memory streams, tools and volume data.

. (Join-Path $PSScriptRoot 'service-recovery.ps1')

$script:BackupHost='127.0.0.1'
$script:BackupPort=15432
$script:BackupUser='manager'
$script:BackupSourceDatabase='postgres'
$script:BackupTargetPrefix='mm_restore_verify_'
$script:BackupSchema='media-manager-backup-v1'
$script:BackupMinFreeBytes=[int64]21474836480
$script:BackupStatementTimeoutMilliseconds=30000
$script:BackupMaxManifestBytes=1048576

function ConvertTo-BackupHexString {
    param([AllowNull()][byte[]]$Bytes)
    if($null -eq $Bytes){return ''}
    $builder=New-Object System.Text.StringBuilder
    foreach($value in $Bytes){[void]$builder.Append($value.ToString('x2'))}
    return $builder.ToString()
}

function ConvertTo-BackupWindowsArgument {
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

function ConvertTo-BackupRedactedText {
    param([AllowNull()][AllowEmptyString()][string]$Text,[string[]]$Secrets=@())
    if($null -eq $Text){return ''}
    $value=[string]$Text
    if($null -ne $Secrets){
        foreach($secret in $Secrets){
            if($null -eq $secret){continue}
            $item=[string]$secret
            if($item.Length -eq 0){continue}
            $value=$value.Replace($item,'<redacted>')
            $escaped=[Uri]::EscapeDataString($item)
            if($escaped.Length -gt 0 -and $escaped -cne $item){$value=$value.Replace($escaped,'<redacted>')}
        }
    }
    $value=[regex]::Replace($value,'(?i)(postgres(?:ql)?://[^\s:/@]+:)[^\s@/]+@','$1<redacted>@')
    $value=[regex]::Replace($value,'(?i)((?:PGPASSWORD|sslpassword|password|passwd|passfile)\s*[=:]\s*)(?:"[^"]*"|''[^'']*''|[^\s;,''"]+)','$1<redacted>')
    $value=[regex]::Replace($value,'(?i)(Bearer\s+)[A-Za-z0-9._~+/-]+=*','$1<redacted>')
    if($value.Length -gt 1500){$value=$value.Substring(0,1500)+'[truncated]'}
    return $value
}

function ConvertTo-BackupFullPath {
    param([Parameter(Mandatory=$true)][AllowEmptyString()][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){throw 'Empty path'}
    $full=[IO.Path]::GetFullPath($Path)
    $root=[IO.Path]::GetPathRoot($full)
    if($full.Length -gt $root.Length){$full=$full.TrimEnd([char[]]@('\','/'))}
    return $full
}

function Get-BackupConnectionCredential {
    param([AllowNull()][hashtable]$Environment=@{},[AllowNull()][AllowEmptyString()][string]$FallbackPassword=$null)
    $environmentPassword=$null
    if($null -ne $Environment){
        foreach($key in @($Environment.Keys)){
            $name=[string]$key
            if($name -match '(?i)^PG'){
                if($name -ieq 'PGPASSWORD'){
                    $value=$Environment[$key]
                    if($null -ne $value -and ([string]$value).Length -gt 0){$environmentPassword=[string]$value}
                    continue
                }
                throw "Connection override rejected: $name"
            }
        }
    }
    $fallback=$null
    if($null -ne $FallbackPassword -and $FallbackPassword.Length -gt 0){$fallback=$FallbackPassword}
    if($null -ne $environmentPassword -and $null -ne $fallback -and $environmentPassword -cne $fallback){
        throw 'Database credential conflict'
    }
    $credential=$null
    if($null -ne $environmentPassword){$credential=$environmentPassword}else{$credential=$fallback}
    if([string]::IsNullOrEmpty($credential)){throw 'Missing database credential'}
    return [string]$credential
}

function Get-BackupUtcNow {
    return [DateTime]::UtcNow
}

function New-BackupIdentifier {
    return [guid]::NewGuid().ToString('N').ToLowerInvariant()
}

function Invoke-BackupSleep {
    param([int]$Milliseconds)
    if($Milliseconds -gt 0){Start-Sleep -Milliseconds $Milliseconds}
}

function Test-BackupFileExists {
    param([Parameter(Mandatory=$true)][string]$Path)
    return (Test-Path -LiteralPath $Path -PathType Leaf)
}

function Get-BackupPathItem {
    param([Parameter(Mandatory=$true)][string]$Path)
    $item=$null
    try{$item=Get-Item -LiteralPath $Path -Force -ErrorAction Stop}catch{
        return [pscustomobject]@{ Exists=$false; FullName=$null; Container=$false; LinkType=$null; Reparse=$false }
    }
    $linkType=$null
    if($null -ne $item.PSObject.Properties['LinkType']){$linkType=$item.LinkType}
    $container=$false
    if($null -ne $item.PSObject.Properties['PSIsContainer']){$container=($item.PSIsContainer -eq $true)}else{$container=($item -is [IO.DirectoryInfo])}
    $reparse=((([int]$item.Attributes) -band ([int][IO.FileAttributes]::ReparsePoint)) -ne 0)
    return [pscustomobject]@{ Exists=$true; FullName=[string]$item.FullName; Container=$container; LinkType=$linkType; Reparse=$reparse }
}

function Resolve-BackupRuntimeRoot {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot)
    $repo=ConvertTo-BackupFullPath $RepositoryRoot
    $runtimePath=Join-Path $repo '.runtime'
    $item=Get-BackupPathItem -Path $runtimePath
    if(!$item.Exists -or !$item.Container -or ![string]::IsNullOrEmpty([string]$item.LinkType) -and $item.LinkType -ine 'Junction'){
        throw 'Runtime directory unavailable or unsafe'
    }
    if(![string]::IsNullOrWhiteSpace([string]$item.FullName) -and !(Test-RecoveryPathEqual ([string]$item.FullName) $runtimePath)){
        throw 'Runtime directory identity mismatch'
    }
    if($item.Reparse -or ![string]::IsNullOrEmpty([string]$item.LinkType)){
        if([string]$item.LinkType -ine 'Junction'){throw 'Runtime directory unavailable or unsafe'}
        try{
            $diskItem=Get-Item -LiteralPath $runtimePath -Force -ErrorAction Stop
            if($null -eq $diskItem -or -not $diskItem.PSIsContainer){throw 'missing'}
        }catch{throw 'Runtime directory unavailable or unsafe'}
        try{
            $verified=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $repo
        }catch{throw 'Runtime directory unavailable or unsafe'}
        if([string]::IsNullOrWhiteSpace([string]$verified)){throw 'Runtime directory unavailable or unsafe'}
        return [string]$verified
    }
    return (Get-RecoveryCanonicalPath -Path $runtimePath)
}

function Open-BackupExclusiveFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    return [IO.File]::Open($Path,[IO.FileMode]::CreateNew,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
}

function Open-BackupReadFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    return [IO.File]::Open($Path,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
}

function Remove-BackupFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    if(Test-Path -LiteralPath $Path -PathType Leaf){[IO.File]::Delete($Path)}
}

function New-BackupDirectory {
    param([Parameter(Mandatory=$true)][string]$Path)
    [void][IO.Directory]::CreateDirectory($Path)
}

function Get-BackupDriveState {
    param([Parameter(Mandatory=$true)][string]$Path)
    $full=ConvertTo-BackupFullPath $Path
    $root=[IO.Path]::GetPathRoot($full)
    $letter=($root.TrimEnd('\')).TrimEnd(':')
    if($letter.Length -ne 1){throw 'Unsupported volume root'}
    $volume=Get-Volume -DriveLetter $letter -ErrorAction Stop
    $partition=Get-Partition -DriveLetter $letter -ErrorAction Stop
    $disk=@($partition | Get-Disk -ErrorAction Stop) | Select-Object -First 1
    $mediaType=if($null -eq $disk){''}else{[string]$disk.MediaType}
    if($null -ne $disk -and [string]::IsNullOrWhiteSpace($mediaType)){
        try{
            $physical=@(Get-PhysicalDisk -DeviceNumber ([int]$disk.Number) -ErrorAction Stop) | Select-Object -First 1
            if($null -ne $physical){$mediaType=[string]$physical.MediaType}
        }catch{}
    }
    if($null -eq $disk){throw 'Disk unavailable'}
    return [pscustomobject]@{
        Root=$root
        Volume=[pscustomobject]@{
            DriveLetter=[string]$volume.DriveLetter
            DriveType=[string]$volume.DriveType
            FileSystem=[string]$volume.FileSystem
            HealthStatus=[string]$volume.HealthStatus
            UniqueId=[string]$volume.UniqueId
            Size=[int64]$volume.Size
            SizeRemaining=[int64]$volume.SizeRemaining
        }
        Disk=[pscustomobject]@{
            BusType=[string]$disk.BusType
            MediaType=$mediaType
            SerialNumber=[string]$disk.SerialNumber
            HealthStatus=[string]$disk.HealthStatus
        }
    }
}

function Get-BackupToolPath {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot,[Parameter(Mandatory=$true)][string]$Tool)
    if(@('psql','pg_dump','pg_restore') -notcontains $Tool){throw 'Unsupported PostgreSQL tool'}
    $bin=Join-Path (Join-Path (ConvertTo-BackupFullPath $RepositoryRoot) '.tools') 'pgsql\bin'
    $path=Join-Path $bin ($Tool+'.exe')
    if(!(Test-Path -LiteralPath $path -PathType Leaf)){throw "PostgreSQL tool unavailable: $Tool"}
    return $path
}

function Invoke-BackupTool {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Tool,
        [Parameter(Mandatory=$true)][string[]]$Arguments,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000,
        [AllowNull()][System.IO.Stream]$InputStream=$null,
        [AllowNull()][System.IO.Stream]$OutputStream=$null
    )
    $result=[ordered]@{ ExitCode=-1; TimedOut=$false; StdOut=''; StdErr='' }
    $process=$null
    try{
        $exe=Get-BackupToolPath -RepositoryRoot $RepositoryRoot -Tool $Tool
        $encoding=New-Object System.Text.UTF8Encoding -ArgumentList @($false)
        $psi=New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName=$exe
        $psi.Arguments=(@($Arguments | ForEach-Object { ConvertTo-BackupWindowsArgument ([string]$_) }) -join ' ')
        $psi.UseShellExecute=$false
        $psi.CreateNoWindow=$true
        $psi.RedirectStandardInput=$true
        $psi.RedirectStandardOutput=$true
        $psi.RedirectStandardError=$true
        $psi.StandardOutputEncoding=$encoding
        $psi.StandardErrorEncoding=$encoding
        foreach($key in @($psi.EnvironmentVariables.Keys)){
            if(([string]$key) -match '(?i)^PG'){$psi.EnvironmentVariables.Remove([string]$key)}
        }
        $psi.EnvironmentVariables['PGPASSWORD']=$Password
        $process=New-Object System.Diagnostics.Process
        $process.StartInfo=$psi
        try{
            if(!$process.Start()){
                $result.StdErr='Failed to start PostgreSQL tool'
                return [pscustomobject]$result
            }
        }catch{
            $result.StdErr='Failed to start PostgreSQL tool'
            return [pscustomobject]$result
        }
        $timeout=[Math]::Max(1,$TimeoutMilliseconds)
        $deadline=[DateTime]::UtcNow.AddMilliseconds($timeout)
        $stderrTask=$process.StandardError.ReadToEndAsync()
        $stdoutTask=$null
        $copyTask=$null
        $timedOut=$false
        if($null -ne $OutputStream){
            $copyTask=$process.StandardOutput.BaseStream.CopyToAsync($OutputStream)
        }else{
            $stdoutTask=$process.StandardOutput.ReadToEndAsync()
        }
        if($null -ne $InputStream){
            $buffer=New-Object byte[] 65536
            try{
                while($true){
                    if($process.HasExited){break}
                    $read=$InputStream.Read($buffer,0,$buffer.Length)
                    if($read -le 0){break}
                    $remainingMs=[int][Math]::Min(2147483647.0,[Math]::Max(0.0,($deadline-[DateTime]::UtcNow).TotalMilliseconds))
                    if($remainingMs -le 0){$timedOut=$true;break}
                    $writeTask=$process.StandardInput.BaseStream.WriteAsync($buffer,0,$read)
                    if(!$writeTask.Wait($remainingMs)){$timedOut=$true;break}
                }
            }catch{
            }
            if(!$timedOut){try{$process.StandardInput.BaseStream.Close()}catch{}}
        }else{
            try{$process.StandardInput.Close()}catch{}
        }
        if(!$timedOut){
            $remainingMs=[int][Math]::Min(2147483647.0,[Math]::Max(0.0,($deadline-[DateTime]::UtcNow).TotalMilliseconds))
            if($remainingMs -gt 0){
                if(!$process.WaitForExit($remainingMs)){$timedOut=$true}
            }elseif(!$process.HasExited){
                $timedOut=$true
            }
        }
        if($timedOut){
            try{if(!$process.HasExited){$process.Kill()}}catch{}
            try{[void]$process.WaitForExit(5000)}catch{}
            $result.TimedOut=$true
            $result.ExitCode=-1
            return [pscustomobject]$result
        }
        try{$process.WaitForExit()}catch{}
        if($null -ne $copyTask){
            try{
                if(!$copyTask.Wait(5000)){
                    $result.StdErr='Output stream did not finish'
                    $result.ExitCode=-1
                    return [pscustomobject]$result
                }
            }catch{
                $result.StdErr='Output stream failed'
                $result.ExitCode=-1
                return [pscustomobject]$result
            }
        }
        if($null -ne $stdoutTask){
            try{
                if(!$stdoutTask.Wait(5000)){
                    $result.StdErr='Standard output did not finish'
                    $result.ExitCode=-1
                    return [pscustomobject]$result
                }
                $result.StdOut=[string]$stdoutTask.GetAwaiter().GetResult()
            }catch{
                $result.StdOut=''
            }
        }
        try{$result.StdErr=[string]$stderrTask.GetAwaiter().GetResult()}catch{}
        $result.ExitCode=[int]$process.ExitCode
        return [pscustomobject]$result
    }catch{
        $result.StdErr=[string]$_.Exception.Message
        $result.ExitCode=-1
        return [pscustomobject]$result
    }finally{
        if($null -ne $process){try{$process.Dispose()}catch{}}
    }
}

function Assert-BackupDestination {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [int64]$EstimatedBytes=0,
        [int64]$MinimumFreeBytes=$script:BackupMinFreeBytes,
        [switch]$RequireBackupRoot
    )
    if($EstimatedBytes -lt 0){throw 'Invalid backup size estimate'}
    if($MinimumFreeBytes -lt 0){throw 'Invalid minimum free space'}
    $repo=ConvertTo-BackupFullPath $RepositoryRoot
    $repoItem=Get-BackupPathItem -Path $repo
    if(!$repoItem.Exists -or !$repoItem.Container -or $repoItem.Reparse -or ![string]::IsNullOrEmpty([string]$repoItem.LinkType)){
        throw 'Repository root unavailable or unsafe'
    }
    if(![string]::IsNullOrWhiteSpace([string]$repoItem.FullName) -and !(Test-RecoveryPathEqual ([string]$repoItem.FullName) $repo)){
        throw 'Repository root identity mismatch'
    }
    $runtimePath=Resolve-BackupRuntimeRoot -RepositoryRoot $repo
    $pgPath=Join-Path $runtimePath 'pg'
    $pgItem=Get-BackupPathItem -Path $pgPath
    if(!$pgItem.Exists -or !$pgItem.Container -or $pgItem.Reparse -or ![string]::IsNullOrEmpty([string]$pgItem.LinkType)){
        throw 'Database directory unavailable or unsafe'
    }
    if(![string]::IsNullOrWhiteSpace([string]$pgItem.FullName) -and !(Test-RecoveryPathEqual ([string]$pgItem.FullName) $pgPath)){
        throw 'Database directory identity mismatch'
    }
    $backupRoot=Join-Path $runtimePath 'backups'
    $backupItem=Get-BackupPathItem -Path $backupRoot
    if($backupItem.Exists){
        if(!$backupItem.Container -or $backupItem.Reparse -or ![string]::IsNullOrEmpty([string]$backupItem.LinkType)){
            throw 'Backup directory unsafe'
        }
        if(![string]::IsNullOrWhiteSpace([string]$backupItem.FullName) -and !(Test-RecoveryPathEqual ([string]$backupItem.FullName) $backupRoot)){
            throw 'Backup directory identity mismatch'
        }
    }elseif($RequireBackupRoot){
        throw 'Backup directory unavailable'
    }
    $driveState=$null
    try{$driveState=Get-BackupDriveState -Path $backupRoot}catch{throw 'Backup volume unavailable'}
    if($null -eq $driveState){throw 'Backup volume unavailable'}
    $stateRoot=[string](Get-RecoveryField $driveState 'Root')
    $volume=Get-RecoveryField $driveState 'Volume'
    $disk=Get-RecoveryField $driveState 'Disk'
    if($null -eq $volume -or $null -eq $disk){throw 'Backup volume identity unavailable'}
    $expectedRoot=[IO.Path]::GetPathRoot($repo)
    if([string]::IsNullOrWhiteSpace($stateRoot) -or !(Test-RecoveryPathEqual $stateRoot $expectedRoot)){
        throw 'Backup volume differs from repository volume'
    }
    if([string](Get-RecoveryField $volume 'DriveType') -ne 'Fixed'){throw 'Backup volume is not fixed'}
    if([string](Get-RecoveryField $volume 'HealthStatus') -ne 'Healthy'){throw 'Backup volume is not healthy'}
    if([string](Get-RecoveryField $volume 'FileSystem') -cne 'NTFS'){throw 'Backup volume is not NTFS'}
    if([string]::IsNullOrWhiteSpace([string](Get-RecoveryField $volume 'UniqueId'))){throw 'Backup volume identity missing'}
    try{
        if([int64](Get-RecoveryField $volume 'Size') -le 0){throw 'size'}
    }catch{throw 'Backup volume size invalid'}
    $free=0
    try{
        $free=[int64](Get-RecoveryField $volume 'SizeRemaining')
    }catch{throw 'Backup free space unavailable'}
    if($free -le 0){throw 'Backup free space unavailable'}
    $busType=[string](Get-RecoveryField $disk 'BusType')
    if(@('NVMe','SATA','RAID','SCSI','SAS') -notcontains $busType){throw 'Backup disk is not internal'}
    if([string](Get-RecoveryField $disk 'MediaType') -ne 'SSD'){throw 'Backup disk is not SSD'}
    if([string]::IsNullOrWhiteSpace([string](Get-RecoveryField $disk 'SerialNumber'))){throw 'Backup disk identity missing'}
    if([string](Get-RecoveryField $disk 'HealthStatus') -ne 'Healthy'){throw 'Backup disk is not healthy'}
    $required=$EstimatedBytes+$MinimumFreeBytes
    if($free -lt $required){throw 'Insufficient backup free space'}
    return [pscustomobject]@{
        RepositoryRoot=$repo
        RuntimeDirectory=$runtimePath
        BackupRoot=$backupRoot
        BackupRootExists=[bool]$backupItem.Exists
        FreeBytes=$free
        RequiredBytes=$required
        VolumeUniqueId=[string](Get-RecoveryField $volume 'UniqueId')
        DiskSerial=[string](Get-RecoveryField $disk 'SerialNumber')
    }
}

function Initialize-BackupDirectory {
    param([Parameter(Mandatory=$true)]$Destination)
    $root=[string](Get-RecoveryField $Destination 'BackupRoot')
    $exists=[bool](Get-RecoveryField $Destination 'BackupRootExists')
    if(!$exists){
        try{New-BackupDirectory -Path $root}catch{throw 'Backup directory creation failed'}
        $item=Get-BackupPathItem -Path $root
        if(!$item.Exists -or !$item.Container -or $item.Reparse -or ![string]::IsNullOrEmpty([string]$item.LinkType)){
            throw 'Backup directory creation failed'
        }
        if(![string]::IsNullOrWhiteSpace([string]$item.FullName) -and !(Test-RecoveryPathEqual ([string]$item.FullName) $root)){
            throw 'Backup directory identity mismatch'
        }
    }
    return $root
}

function Get-BackupStreamSha256 {
    param([Parameter(Mandatory=$true)][System.IO.Stream]$Stream)
    if(!$Stream.CanRead -or !$Stream.CanSeek){throw 'Backup stream is not readable and seekable'}
    $Stream.Position=0
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$digest=$sha.ComputeHash($Stream)}finally{$sha.Dispose()}
    $Stream.Position=0
    return (ConvertTo-BackupHexString $digest)
}

function Remove-BackupFileWithRetry {
    param([Parameter(Mandatory=$true)][string]$Path,[int]$Attempts=5,[int]$DelayMilliseconds=100)
    if($Attempts -lt 1){return $false}
    for($attempt=1;$attempt -le $Attempts;$attempt++){
        try{
            if(!(Test-BackupFileExists -Path $Path)){return $true}
            Remove-BackupFile -Path $Path
            if(!(Test-BackupFileExists -Path $Path)){return $true}
        }catch{
        }
        if($attempt -lt $Attempts -and $DelayMilliseconds -gt 0){Invoke-BackupSleep -Milliseconds $DelayMilliseconds}
    }
    return $false
}

function Invoke-BackupSql {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Database,
        [Parameter(Mandatory=$true)][string]$Sql,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000
    )
    $queryTimeout=[Math]::Max(1000,[Math]::Min($TimeoutMilliseconds,60000))
    $arguments=@('-X','-q','-w','-v','ON_ERROR_STOP=1','-h',$script:BackupHost,'-p',[string]$script:BackupPort,'-U',$script:BackupUser,'-d',$Database,'-A','-t','-F','|','-c',$Sql)
    $result=Invoke-BackupTool -RepositoryRoot $RepositoryRoot -Tool 'psql' -Arguments $arguments -Password $Password -TimeoutMilliseconds $queryTimeout
    if([bool](Get-RecoveryField $result 'TimedOut')){throw 'Database query timed out'}
    if([int](Get-RecoveryField $result 'ExitCode') -ne 0){
        $detail=ConvertTo-BackupRedactedText -Text ([string](Get-RecoveryField $result 'StdErr')) -Secrets @($Password)
        throw ('Database query failed: '+$detail)
    }
    return [string](Get-RecoveryField $result 'StdOut')
}

function Assert-BackupServerIdentity {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Database,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000
    )
    if([string]::IsNullOrWhiteSpace($Database) -or $Database -cnotmatch '^[A-Za-z_][A-Za-z0-9_]{0,62}$'){throw 'Invalid database identity'}
    $sql="SET statement_timeout = 5000; SELECT current_database() || '|' || current_user || '|' || coalesce(host(inet_server_addr()),'') || '|' || coalesce(inet_server_port()::text,'') || '|' || current_setting('data_directory') || '|' || pg_is_in_recovery()::text"
    $text=Invoke-BackupSql -RepositoryRoot $RepositoryRoot -Database $Database -Sql $sql -Password $Password -TimeoutMilliseconds ([Math]::Min($TimeoutMilliseconds,15000))
    $lines=@($text -split "\r?\n" | Where-Object { $_.Trim().Length -gt 0 })
    if($lines.Count -ne 1){throw 'Unexpected database identity response'}
    $fields=@($lines[0].Trim() -split '\|')
    if($fields.Count -ne 6){throw 'Unexpected database identity response'}
    if($fields[0] -cne $Database){throw 'Database identity mismatch: name'}
    if($fields[1] -cne $script:BackupUser){throw 'Database identity mismatch: user'}
    if($fields[2] -cne $script:BackupHost){throw 'Database identity mismatch: address'}
    if($fields[3] -cne [string]$script:BackupPort){throw 'Database identity mismatch: port'}
    if($fields[5] -cne 'false'){throw 'Database server is not primary'}
    $expectedData=Join-Path (Resolve-BackupRuntimeRoot -RepositoryRoot $RepositoryRoot) 'pg'
    $actualData=$null
    try{$actualData=Get-RecoveryCanonicalPath -Path ([string]$fields[4])}catch{throw 'Database identity mismatch: data directory'}
    if(!(Test-RecoveryPathEqual $actualData $expectedData)){throw 'Database identity mismatch: data directory'}
    return [pscustomobject]@{ Host=$script:BackupHost; Port=[int]$script:BackupPort; User=$script:BackupUser; Database=$Database; DataDirectory=$expectedData }
}

function Sort-BackupStringsOrdinal {
    param([AllowNull()][string[]]$Values=@())
    $list=New-Object System.Collections.Generic.List[string]
    if($null -ne $Values){
        foreach($value in $Values){if($null -ne $value){$list.Add([string]$value)}}
    }
    $list.Sort([StringComparer]::Ordinal)
    return $list.ToArray()
}

function Get-BackupInventoryFingerprint {
    param([Parameter(Mandatory=$true)]$Tables)
    $lines=New-Object System.Collections.Generic.List[string]
    foreach($table in @($Tables)){
        $name=[string](Get-RecoveryField $table 'name')
        $rows=[string](Get-RecoveryField $table 'rows')
        $digest=[string](Get-RecoveryField $table 'digest')
        $lines.Add($name+'|'+$rows+'|'+$digest)
    }
    $text=([string[]]$lines.ToArray()) -join "`n"
    $bytes=[Text.Encoding]::UTF8.GetBytes($text)
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$digestBytes=$sha.ComputeHash($bytes)}finally{$sha.Dispose()}
    return (ConvertTo-BackupHexString $digestBytes)
}

function Get-BackupDatabaseInventory {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$Database,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000
    )
    $statementTimeout=$script:BackupStatementTimeoutMilliseconds
    $listSql="SET statement_timeout = $statementTimeout; SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    $listText=Invoke-BackupSql -RepositoryRoot $RepositoryRoot -Database $Database -Sql $listSql -Password $Password -TimeoutMilliseconds $TimeoutMilliseconds
    $names=@()
    foreach($line in @($listText -split "\r?\n")){
        $name=$line.Trim()
        if($name.Length -eq 0){continue}
        if($name -cnotmatch '^[A-Za-z_][A-Za-z0-9_]{0,62}$'){throw 'Unsupported table name in inventory'}
        $names+=$name
    }
    if($names.Count -eq 0 -or @($names | Where-Object { $_ -ceq 'migrations' }).Count -eq 0){throw 'Required migrations table missing'}
    $sorted=@(Sort-BackupStringsOrdinal -Values $names)
    for($index=1;$index -lt $sorted.Count;$index++){
        if([string]::Equals($sorted[$index-1],$sorted[$index],[StringComparison]::Ordinal)){throw 'Duplicate table name in inventory'}
    }
    $tables=@()
    foreach($name in $sorted){
        $identifier='"'+$name.Replace('"','""')+'"'
        $sql="SET statement_timeout = $statementTimeout; SELECT count(*)::text || '|' || coalesce(md5(string_agg(md5(t::text), '' ORDER BY md5(t::text))), '') FROM public.$identifier AS t"
        $lineText=Invoke-BackupSql -RepositoryRoot $RepositoryRoot -Database $Database -Sql $sql -Password $Password -TimeoutMilliseconds $TimeoutMilliseconds
        $lines=@($lineText -split "\r?\n" | Where-Object { $_.Trim().Length -gt 0 })
        if($lines.Count -ne 1){throw 'Unexpected table inventory response'}
        $fields=@($lines[0].Trim() -split '\|')
        if($fields.Count -ne 2){throw 'Unexpected table inventory response'}
        if($fields[0] -cnotmatch '^[0-9]{1,18}$'){throw 'Invalid table row count in inventory'}
        $rows=[int64]0
        if(![int64]::TryParse($fields[0],[ref]$rows) -or $rows -lt 0){throw 'Invalid table row count in inventory'}
        $digest=[string]$fields[1]
        if($rows -eq 0){
            if($digest.Length -ne 0){throw 'Invalid table digest in inventory'}
        }else{
            if($digest -cnotmatch '^[a-f0-9]{32}$'){throw 'Invalid table digest in inventory'}
        }
        $tables+=[pscustomobject][ordered]@{ name=$name; rows=$rows; digest=$digest }
    }
    $fingerprint=Get-BackupInventoryFingerprint -Tables $tables
    return [pscustomobject][ordered]@{ tables=@($tables); fingerprint=$fingerprint }
}

function Compare-BackupInventory {
    param([Parameter(Mandatory=$true)]$Expected,[Parameter(Mandatory=$true)]$Actual)
    $differences=@()
    $expectedTables=@(Get-RecoveryField $Expected 'tables')
    $actualTables=@(Get-RecoveryField $Actual 'tables')
    $expectedFingerprint=[string](Get-RecoveryField $Expected 'fingerprint')
    $actualFingerprint=[string](Get-RecoveryField $Actual 'fingerprint')
    if($expectedFingerprint -cne $actualFingerprint){$differences+='inventory fingerprint differs'}
    if($expectedTables.Count -ne $actualTables.Count){$differences+=('table count differs: expected '+$expectedTables.Count+', restored '+$actualTables.Count)}
    $limit=[Math]::Min($expectedTables.Count,$actualTables.Count)
    for($index=0;$index -lt $limit;$index++){
        $left=$expectedTables[$index]
        $right=$actualTables[$index]
        $leftName=[string](Get-RecoveryField $left 'name')
        $rightName=[string](Get-RecoveryField $right 'name')
        if(![string]::Equals($leftName,$rightName,[StringComparison]::Ordinal)){
            $differences+=('table name differs at position '+($index+1))
            continue
        }
        $leftRows=[int64](Get-RecoveryField $left 'rows')
        $rightRows=[int64](Get-RecoveryField $right 'rows')
        if($leftRows -ne $rightRows){$differences+=('row count differs for '+$leftName)}
        $leftDigest=[string](Get-RecoveryField $left 'digest')
        $rightDigest=[string](Get-RecoveryField $right 'digest')
        if($leftDigest -cne $rightDigest){$differences+=('content digest differs for '+$leftName)}
    }
    return [pscustomobject]@{ Match=($differences.Count -eq 0); Differences=@($differences) }
}

function ConvertTo-BackupInt64 {
    param($Value,[Parameter(Mandatory=$true)][string]$Field)
    if($Value -is [int] -or $Value -is [long]){
        return [int64]$Value
    }
    throw "Invalid manifest integer: $Field"
}

function ConvertFrom-BackupManifest {
    param([Parameter(Mandatory=$true)][string]$Json,[Parameter(Mandatory=$true)][string]$RepositoryRoot)
    if([string]::IsNullOrWhiteSpace($Json)){throw 'Empty backup manifest'}
    $manifest=$null
    $convertParameters=@{ InputObject=$Json; ErrorAction='Stop' }
    if((Get-Command ConvertFrom-Json).Parameters.ContainsKey('DateKind')){$convertParameters['DateKind']='String'}
    try{$manifest=ConvertFrom-Json @convertParameters}catch{throw 'Invalid backup manifest JSON'}
    if($null -eq $manifest -or $manifest -isnot [pscustomobject]){throw 'Invalid backup manifest root'}
    if([string](Get-RecoveryField $manifest 'schema') -cne $script:BackupSchema){throw 'Unsupported backup manifest schema'}
    if([string](Get-RecoveryField $manifest 'format') -cne 'pg_dump-custom'){throw 'Unsupported backup format'}
    $createdRaw=Get-RecoveryField $manifest 'createdAt'
    $created=$null
    if($createdRaw -is [DateTime]){
        $created=([DateTime]$createdRaw).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture)
    }else{
        $created=[string]$createdRaw
        if($created -cnotmatch '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'){throw 'Invalid backup creation time'}
    }
    $parsedCreated=[DateTimeOffset]::MinValue
    if(![DateTimeOffset]::TryParse($created,[Globalization.CultureInfo]::InvariantCulture,[Globalization.DateTimeStyles]::AssumeUniversal -bor [Globalization.DateTimeStyles]::AdjustToUniversal,[ref]$parsedCreated)){
        throw 'Invalid backup creation time'
    }
    $dumpFile=[string](Get-RecoveryField $manifest 'dumpFile')
    if($dumpFile -cnotmatch '^media-manager-[0-9]{8}T[0-9]{6}[0-9]{3}Z-[a-f0-9]{32}\.dump$'){throw 'Invalid backup dump file name'}
    $dumpBytes=ConvertTo-BackupInt64 -Value (Get-RecoveryField $manifest 'dumpBytes') -Field 'dumpBytes'
    if($dumpBytes -le 0){throw 'Invalid backup dump size'}
    $dumpSha256=[string](Get-RecoveryField $manifest 'dumpSha256')
    if($dumpSha256 -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid backup checksum'}
    $databaseBytes=ConvertTo-BackupInt64 -Value (Get-RecoveryField $manifest 'databaseBytes') -Field 'databaseBytes'
    if($databaseBytes -le 0){throw 'Invalid backup database size'}
    $source=Get-RecoveryField $manifest 'source'
    if($null -eq $source -or $source -isnot [pscustomobject]){throw 'Invalid backup source'}
    if([string](Get-RecoveryField $source 'host') -cne $script:BackupHost){throw 'Backup source host mismatch'}
    $sourcePort=ConvertTo-BackupInt64 -Value (Get-RecoveryField $source 'port') -Field 'port'
    if($sourcePort -ne [int64]$script:BackupPort){throw 'Backup source port mismatch'}
    if([string](Get-RecoveryField $source 'user') -cne $script:BackupUser){throw 'Backup source user mismatch'}
    if([string](Get-RecoveryField $source 'database') -cne $script:BackupSourceDatabase){throw 'Backup source database mismatch'}
    $dataDirectory=[string](Get-RecoveryField $source 'dataDirectory')
    $expectedData=Join-Path (Resolve-BackupRuntimeRoot -RepositoryRoot $RepositoryRoot) 'pg'
    $actualData=$null
    try{$actualData=Get-RecoveryCanonicalPath -Path $dataDirectory}catch{throw 'Backup source data directory mismatch'}
    if(!(Test-RecoveryPathEqual $actualData $expectedData)){throw 'Backup source data directory mismatch'}
    $inventory=Get-RecoveryField $manifest 'inventory'
    if($null -eq $inventory -or $inventory -isnot [pscustomobject]){throw 'Invalid backup inventory'}
    $tablesRaw=Get-RecoveryField $inventory 'tables'
    if($null -eq $tablesRaw -or $tablesRaw -isnot [System.Array]){throw 'Invalid backup inventory tables'}
    $tables=@()
    $seen=New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::Ordinal)
    $previousName=$null
    foreach($item in @($tablesRaw)){
        if($null -eq $item -or $item -isnot [pscustomobject]){throw 'Invalid backup inventory table'}
        $name=[string](Get-RecoveryField $item 'name')
        if($name -cnotmatch '^[A-Za-z_][A-Za-z0-9_]{0,62}$'){throw 'Invalid backup inventory table name'}
        if(!$seen.Add($name)){throw 'Duplicate backup inventory table'}
        if($null -ne $previousName -and [string]::CompareOrdinal($previousName,$name) -ge 0){throw 'Backup inventory tables are not sorted'}
        $previousName=$name
        $rows=ConvertTo-BackupInt64 -Value (Get-RecoveryField $item 'rows') -Field 'rows'
        if($rows -lt 0){throw 'Invalid backup inventory row count'}
        $rawDigest=Get-RecoveryField $item 'digest'
        if($null -eq $rawDigest){throw 'Invalid backup inventory digest'}
        $digest=[string]$rawDigest
        if($rows -eq 0){
            if($digest.Length -ne 0){throw 'Invalid backup inventory digest'}
        }else{
            if($digest -cnotmatch '^[a-f0-9]{32}$'){throw 'Invalid backup inventory digest'}
        }
        $tables+=[pscustomobject][ordered]@{ name=$name; rows=$rows; digest=$digest }
    }
    if($tables.Count -eq 0 -or @($tables | Where-Object { $_.name -ceq 'migrations' }).Count -eq 0){throw 'Required migrations table missing from manifest'}
    $fingerprint=[string](Get-RecoveryField $inventory 'fingerprint')
    if($fingerprint -cnotmatch '^[a-f0-9]{64}$'){throw 'Invalid backup inventory fingerprint'}
    $computed=Get-BackupInventoryFingerprint -Tables $tables
    if($computed -cne $fingerprint){throw 'Backup manifest inventory fingerprint mismatch'}
    return [pscustomobject][ordered]@{
        schema=$script:BackupSchema
        createdAt=$created
        format='pg_dump-custom'
        dumpFile=$dumpFile
        dumpBytes=$dumpBytes
        dumpSha256=$dumpSha256
        databaseBytes=$databaseBytes
        source=[pscustomobject][ordered]@{ host=$script:BackupHost; port=[int]$script:BackupPort; user=$script:BackupUser; database=$script:BackupSourceDatabase; dataDirectory=$expectedData }
        inventory=[pscustomobject][ordered]@{ tables=@($tables); fingerprint=$fingerprint }
    }
}

function Read-BackupManifestText {
    param([Parameter(Mandatory=$true)][string]$Path)
    $stream=$null
    try{
        $stream=Open-BackupReadFile -Path $Path
        if($null -eq $stream){throw 'Manifest unavailable'}
        if($stream.Length -gt $script:BackupMaxManifestBytes){throw 'Manifest file is too large'}
        $memory=New-Object System.IO.MemoryStream
        try{
            $buffer=New-Object byte[] 8192
            $total=0
            while($true){
                $read=$stream.Read($buffer,0,$buffer.Length)
                if($read -le 0){break}
                $total+=$read
                if($total -gt $script:BackupMaxManifestBytes){throw 'Manifest file is too large'}
                $memory.Write($buffer,0,$read)
            }
            $bytes=$memory.ToArray()
        }finally{
            $memory.Dispose()
        }
        $utf8=New-Object System.Text.UTF8Encoding -ArgumentList @($false,$true)
        try{return $utf8.GetString($bytes)}catch{throw 'Invalid backup manifest encoding'}
    }finally{
        if($null -ne $stream){try{$stream.Dispose()}catch{}}
    }
}

function Test-BackupRestoreTargetName {
    param([AllowNull()][AllowEmptyString()][string]$TargetDatabase)
    if([string]::IsNullOrEmpty($TargetDatabase)){return $false}
    if($TargetDatabase -cnotmatch '^mm_restore_verify_[a-f0-9]{32}$'){return $false}
    foreach($reserved in @('postgres','template0','template1')){
        if($TargetDatabase -ieq $reserved){return $false}
    }
    return $true
}

function Assert-BackupRestoreTargetName {
    param([AllowNull()][AllowEmptyString()][string]$TargetDatabase)
    if(!(Test-BackupRestoreTargetName -TargetDatabase $TargetDatabase)){throw 'Invalid restore target name'}
}

function New-BackupRestoreTargetName {
    $target=$script:BackupTargetPrefix+(New-BackupIdentifier).ToLowerInvariant()
    Assert-BackupRestoreTargetName -TargetDatabase $target
    return $target
}

function Test-BackupDatabaseExists {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$TargetDatabase,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$TimeoutMilliseconds=60000
    )
    Assert-BackupRestoreTargetName -TargetDatabase $TargetDatabase
    $sql="SET statement_timeout = 5000; SELECT count(*)::text FROM pg_database WHERE datname = '"+$TargetDatabase+"'"
    $text=(Invoke-BackupSql -RepositoryRoot $RepositoryRoot -Database $script:BackupSourceDatabase -Sql $sql -Password $Password -TimeoutMilliseconds $TimeoutMilliseconds).Trim()
    if($text -ceq '0'){return $false}
    if($text -ceq '1'){return $true}
    throw 'Unexpected database existence response'
}

function Remove-BackupDisposableTarget {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$TargetDatabase,
        [Parameter(Mandatory=$true)][string]$Password,
        [int]$Attempts=5,
        [int]$DelayMilliseconds=200,
        [int]$TimeoutMilliseconds=60000
    )
    if($Attempts -lt 1){return [pscustomobject]@{ Cleaned=$false; Attempts=0; Detail='invalid cleanup attempts' }}
    if(!(Test-BackupRestoreTargetName -TargetDatabase $TargetDatabase)){
        return [pscustomobject]@{ Cleaned=$false; Attempts=0; Detail='target failed safety validation; preserved' }
    }
    # Only call after restore preflight positively established a fresh disposable target.
    # This ordinary DROP never terminates sessions, never forces removal, and bounds retries.
    $arguments=@('-X','-q','-w','-v','ON_ERROR_STOP=1','-h',$script:BackupHost,'-p',[string]$script:BackupPort,'-U',$script:BackupUser,'-d',$script:BackupSourceDatabase,'-A','-t','-F','|','-c',('DROP DATABASE IF EXISTS "'+$TargetDatabase+'"'))
    for($attempt=1;$attempt -le $Attempts;$attempt++){
        $failed=$false
        try{
            $result=Invoke-BackupTool -RepositoryRoot $RepositoryRoot -Tool 'psql' -Arguments $arguments -Password $Password -TimeoutMilliseconds ([Math]::Max(1000,[Math]::Min($TimeoutMilliseconds,60000)))
            if([bool](Get-RecoveryField $result 'TimedOut')){$failed=$true}
            if([int](Get-RecoveryField $result 'ExitCode') -ne 0){$failed=$true}
        }catch{
            $failed=$true
        }
        if(!$failed){
            try{
                if(!(Test-BackupDatabaseExists -RepositoryRoot $RepositoryRoot -TargetDatabase $TargetDatabase -Password $Password -TimeoutMilliseconds $TimeoutMilliseconds)){
                    return [pscustomobject]@{ Cleaned=$true; Attempts=$attempt; Detail=$null }
                }
            }catch{
            }
        }
        if($attempt -lt $Attempts -and $DelayMilliseconds -gt 0){Invoke-BackupSleep -Milliseconds $DelayMilliseconds}
    }
    return [pscustomobject]@{ Cleaned=$false; Attempts=$Attempts; Detail='bounded cleanup attempts exhausted' }
}

function Invoke-BackupCreate {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [AllowNull()][hashtable]$Environment=@{},
        [AllowNull()][AllowEmptyString()][string]$FallbackPassword=$null,
        [int]$TimeoutMilliseconds=900000,
        [int]$LockTimeoutMilliseconds=15000,
        [int64]$MinimumFreeBytes=$script:BackupMinFreeBytes
    )
    $password=$null
    try{
        if($TimeoutMilliseconds -lt 1000 -or $TimeoutMilliseconds -gt 3600000){throw 'Invalid timeout'}
        if($LockTimeoutMilliseconds -lt 100 -or $LockTimeoutMilliseconds -gt 300000){throw 'Invalid lock timeout'}
        if($MinimumFreeBytes -lt 0){throw 'Invalid minimum free space'}
        $password=Get-BackupConnectionCredential -Environment $Environment -FallbackPassword $FallbackPassword
        $repo=ConvertTo-BackupFullPath $RepositoryRoot
        $identity=Assert-BackupServerIdentity -RepositoryRoot $repo -Database $script:BackupSourceDatabase -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
        $sizeText=(Invoke-BackupSql -RepositoryRoot $repo -Database $script:BackupSourceDatabase -Sql ("SET statement_timeout = $script:BackupStatementTimeoutMilliseconds; SELECT pg_database_size(current_database())::text") -Password $password -TimeoutMilliseconds $TimeoutMilliseconds).Trim()
        if($sizeText -cnotmatch '^[0-9]{1,18}$'){throw 'Unexpected database size response'}
        $databaseBytes=[int64]0
        if(![int64]::TryParse($sizeText,[ref]$databaseBytes) -or $databaseBytes -le 0){throw 'Invalid database size'}
        $inventory=Get-BackupDatabaseInventory -RepositoryRoot $repo -Database $script:BackupSourceDatabase -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
        $destination=Assert-BackupDestination -RepositoryRoot $repo -EstimatedBytes $databaseBytes -MinimumFreeBytes $MinimumFreeBytes
        $backupRoot=Initialize-BackupDirectory -Destination $destination
        $destination=Assert-BackupDestination -RepositoryRoot $repo -EstimatedBytes $databaseBytes -MinimumFreeBytes $MinimumFreeBytes -RequireBackupRoot
        $backupRoot=[string]$destination.BackupRoot
        $identifier=(New-BackupIdentifier).ToLowerInvariant()
        if($identifier -cnotmatch '^[a-f0-9]{32}$'){throw 'Invalid backup identifier'}
        $now=(Get-BackupUtcNow).ToUniversalTime()
        $fileStamp=$now.ToString('yyyyMMddTHHmmssfffZ',[Globalization.CultureInfo]::InvariantCulture)
        $createdAt=$now.ToString('yyyy-MM-ddTHH:mm:ss.fffZ',[Globalization.CultureInfo]::InvariantCulture)
        $baseName="media-manager-$fileStamp-$identifier"
        $dumpPath=Join-Path $backupRoot ($baseName+'.dump')
        $manifestPath=Join-Path $backupRoot ($baseName+'.manifest.json')
        $dumpStream=$null
        $manifestStream=$null
        $createdDump=$false
        $createdManifest=$false
        $failure=$null
        $summary=$null
        try{
            try{
                $dumpStream=Open-BackupExclusiveFile -Path $dumpPath
                $createdDump=$true
            }catch{
                $detail=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
                throw ('Backup path unavailable; refusing to overwrite: '+$detail)
            }
            try{
                $manifestStream=Open-BackupExclusiveFile -Path $manifestPath
                $createdManifest=$true
            }catch{
                $detail=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
                throw ('Manifest path unavailable; refusing to overwrite: '+$detail)
            }
            $dumpArguments=@('-Fc','-w','--no-owner','--no-privileges',("--lock-wait-timeout=$LockTimeoutMilliseconds"),'-h',$script:BackupHost,'-p',[string]$script:BackupPort,'-U',$script:BackupUser,'-d',$script:BackupSourceDatabase)
            $dump=Invoke-BackupTool -RepositoryRoot $repo -Tool 'pg_dump' -Arguments $dumpArguments -Password $password -TimeoutMilliseconds $TimeoutMilliseconds -OutputStream $dumpStream
            if([bool](Get-RecoveryField $dump 'TimedOut')){throw 'Backup dump timed out'}
            if([int](Get-RecoveryField $dump 'ExitCode') -ne 0){
                $detail=ConvertTo-BackupRedactedText -Text ([string](Get-RecoveryField $dump 'StdErr')) -Secrets @($password)
                throw ('Backup dump failed: '+$detail)
            }
            try{$dumpStream.Flush()}catch{}
            $dumpBytes=[int64]$dumpStream.Length
            if($dumpBytes -le 0){throw 'Backup dump is empty'}
            $dumpSha256=Get-BackupStreamSha256 -Stream $dumpStream
            $manifest=[pscustomobject][ordered]@{
                schema=$script:BackupSchema
                createdAt=$createdAt
                format='pg_dump-custom'
                dumpFile=$baseName+'.dump'
                dumpBytes=$dumpBytes
                dumpSha256=$dumpSha256
                databaseBytes=$databaseBytes
                source=[pscustomobject][ordered]@{ host=$script:BackupHost; port=[int]$script:BackupPort; user=$script:BackupUser; database=$script:BackupSourceDatabase; dataDirectory=[string]$identity.DataDirectory }
                inventory=[pscustomobject][ordered]@{ tables=@($inventory.tables); fingerprint=$inventory.fingerprint }
            }
            $json=ConvertTo-Json -InputObject $manifest -Depth 10 -Compress
            $utf8=New-Object System.Text.UTF8Encoding -ArgumentList @($false)
            $manifestBytes=$utf8.GetBytes($json)
            if($manifestBytes.Length -gt $script:BackupMaxManifestBytes){throw 'Backup manifest is too large'}
            $manifestStream.Write($manifestBytes,0,$manifestBytes.Length)
            try{$manifestStream.Flush()}catch{}
            $summary=[pscustomobject][ordered]@{
                Action='Backup'
                DumpPath=$dumpPath
                ManifestPath=$manifestPath
                DumpBytes=$dumpBytes
                DumpSha256=$dumpSha256
                InventoryFingerprint=$inventory.fingerprint
                Tables=@($inventory.tables | ForEach-Object { [pscustomobject][ordered]@{ name=$_.name; rows=$_.rows } })
            }
        }catch{
            $failure=$_
        }finally{
            if($null -ne $dumpStream){try{$dumpStream.Dispose()}catch{}}
            if($null -ne $manifestStream){try{$manifestStream.Dispose()}catch{}}
        }
        if($null -ne $failure){
            $message=[string]$failure.Exception.Message
            $pending=@()
            if($createdManifest){
                if(!(Remove-BackupFileWithRetry -Path $manifestPath)){$pending+=$manifestPath}
            }
            if($createdDump){
                if(!(Remove-BackupFileWithRetry -Path $dumpPath)){$pending+=$dumpPath}
            }
            if($pending.Count -gt 0){$message+='; cleanup pending for '+($pending -join ', ')}
            throw $message
        }
        return $summary
    }catch{
        $message=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
        throw $message
    }
}

function Invoke-BackupRestoreVerification {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [Parameter(Mandatory=$true)][string]$ManifestPath,
        [AllowNull()][hashtable]$Environment=@{},
        [AllowNull()][AllowEmptyString()][string]$FallbackPassword=$null,
        [AllowNull()][AllowEmptyString()][string]$TargetDatabase=$null,
        [int]$TimeoutMilliseconds=900000,
        [int]$LockTimeoutMilliseconds=15000,
        [int64]$MinimumFreeBytes=$script:BackupMinFreeBytes,
        [int]$CleanupAttempts=5,
        [int]$CleanupDelayMilliseconds=200
    )
    $password=$null
    try{
        if($TimeoutMilliseconds -lt 1000 -or $TimeoutMilliseconds -gt 3600000){throw 'Invalid timeout'}
        if($LockTimeoutMilliseconds -lt 100 -or $LockTimeoutMilliseconds -gt 300000){throw 'Invalid lock timeout'}
        if($MinimumFreeBytes -lt 0){throw 'Invalid minimum free space'}
        if($CleanupAttempts -lt 1 -or $CleanupAttempts -gt 20){throw 'Invalid cleanup attempts'}
        if($CleanupDelayMilliseconds -lt 0 -or $CleanupDelayMilliseconds -gt 10000){throw 'Invalid cleanup delay'}
        $password=Get-BackupConnectionCredential -Environment $Environment -FallbackPassword $FallbackPassword
        $repo=ConvertTo-BackupFullPath $RepositoryRoot
        $backupRoot=Join-Path (Resolve-BackupRuntimeRoot -RepositoryRoot $repo) 'backups'
        $manifestFull=ConvertTo-BackupFullPath $ManifestPath
        $manifestDirectory=[IO.Path]::GetDirectoryName($manifestFull)
        try{$manifestDirectory=Get-RecoveryCanonicalPath -Path $manifestDirectory}catch{throw 'Manifest path must be inside backup directory'}
        if(!(Test-RecoveryPathEqual $manifestDirectory $backupRoot)){throw 'Manifest path must be inside backup directory'}
        $manifestLeaf=[IO.Path]::GetFileName($manifestFull)
        if($manifestLeaf -cnotmatch '^media-manager-[0-9]{8}T[0-9]{6}[0-9]{3}Z-[a-f0-9]{32}\.manifest\.json$'){throw 'Invalid manifest filename'}
        try{$manifestFull=Get-RecoveryCanonicalPath -Path $manifestFull}catch{throw 'Manifest unavailable or unsafe'}
        $manifestItem=Get-BackupPathItem -Path $manifestFull
        if(!$manifestItem.Exists -or $manifestItem.Container -or $manifestItem.Reparse -or ![string]::IsNullOrEmpty([string]$manifestItem.LinkType)){
            throw 'Manifest unavailable or unsafe'
        }
        if(![string]::IsNullOrWhiteSpace([string]$manifestItem.FullName) -and !(Test-RecoveryPathEqual ([string]$manifestItem.FullName) $manifestFull)){
            throw 'Manifest path identity mismatch'
        }
        $manifest=ConvertFrom-BackupManifest -Json (Read-BackupManifestText -Path $manifestFull) -RepositoryRoot $repo
        $expectedDumpFile=$manifestLeaf.Substring(0,$manifestLeaf.Length-'.manifest.json'.Length)+'.dump'
        if($manifest.dumpFile -cne $expectedDumpFile){throw 'Backup manifest filename mismatch'}
        $destination=Assert-BackupDestination -RepositoryRoot $repo -EstimatedBytes $manifest.databaseBytes -MinimumFreeBytes $MinimumFreeBytes -RequireBackupRoot
        $backupRoot=[string]$destination.BackupRoot
        $dumpPath=Join-Path $backupRoot $manifest.dumpFile
        $dumpItem=Get-BackupPathItem -Path $dumpPath
        if(!$dumpItem.Exists -or $dumpItem.Container -or $dumpItem.Reparse -or ![string]::IsNullOrEmpty([string]$dumpItem.LinkType)){
            throw 'Backup dump unavailable or unsafe'
        }
        if(![string]::IsNullOrWhiteSpace([string]$dumpItem.FullName) -and !(Test-RecoveryPathEqual ([string]$dumpItem.FullName) $dumpPath)){
            throw 'Backup dump path identity mismatch'
        }
        $dumpStream=$null
        $target=$null
        $created=$false
        $safeDisposable=$false
        $cleanupOk=$true
        $cleanupDetail=$null
        $primary=$null
        $verified=$null
        try{
            try{
                $dumpStream=Open-BackupReadFile -Path $dumpPath
                if($null -eq $dumpStream){throw 'Backup dump unavailable'}
                if([int64]$dumpStream.Length -ne [int64]$manifest.dumpBytes){throw 'Backup dump size mismatch'}
                $actualDumpHash=Get-BackupStreamSha256 -Stream $dumpStream
                if($actualDumpHash -cne [string]$manifest.dumpSha256){throw 'Backup dump checksum mismatch'}
            }catch{
                $detail=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
                throw $detail
            }
            $null=Assert-BackupServerIdentity -RepositoryRoot $repo -Database $script:BackupSourceDatabase -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
            if([string]::IsNullOrWhiteSpace($TargetDatabase)){
                $target=New-BackupRestoreTargetName
            }else{
                $target=$TargetDatabase
            }
            Assert-BackupRestoreTargetName -TargetDatabase $target
            if($target -ieq $script:BackupSourceDatabase -or $target -ieq [string]$manifest.source.database){
                throw 'Restore target must differ from active database'
            }
            if(Test-BackupDatabaseExists -RepositoryRoot $repo -TargetDatabase $target -Password $password -TimeoutMilliseconds $TimeoutMilliseconds){
                throw 'Restore target already exists; refusing to restore'
            }
            try{
                $null=Invoke-BackupSql -RepositoryRoot $repo -Database $script:BackupSourceDatabase -Sql ('CREATE DATABASE "'+$target+'" TEMPLATE template0') -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
                $created=$true
            }catch{
                $detail=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
                throw ('Restore target creation failed for '+$target+': '+$detail)
            }
            $null=Assert-BackupServerIdentity -RepositoryRoot $repo -Database $target -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
            $sessionCount=(Invoke-BackupSql -RepositoryRoot $repo -Database $target -Sql ("SET statement_timeout = 5000; SELECT count(*)::text FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()") -Password $password -TimeoutMilliseconds $TimeoutMilliseconds).Trim()
            if($sessionCount -cne '0'){throw 'Restore target has other sessions; refusing to restore'}
            $publicTableCount=(Invoke-BackupSql -RepositoryRoot $repo -Database $target -Sql ("SET statement_timeout = 5000; SELECT count(*)::text FROM pg_tables WHERE schemaname = 'public'") -Password $password -TimeoutMilliseconds $TimeoutMilliseconds).Trim()
            if($publicTableCount -cne '0'){throw 'Restore target is not empty; refusing to restore'}
            $safeDisposable=$true
            $dumpStream.Position=0
            $restoreArguments=@('-w','--exit-on-error','--single-transaction','--no-owner','--no-privileges','-h',$script:BackupHost,'-p',[string]$script:BackupPort,'-U',$script:BackupUser,'-d',$target)
            $restore=Invoke-BackupTool -RepositoryRoot $repo -Tool 'pg_restore' -Arguments $restoreArguments -Password $password -TimeoutMilliseconds $TimeoutMilliseconds -InputStream $dumpStream
            if([bool](Get-RecoveryField $restore 'TimedOut')){throw 'Restore timed out'}
            if([int](Get-RecoveryField $restore 'ExitCode') -ne 0){
                $detail=ConvertTo-BackupRedactedText -Text ([string](Get-RecoveryField $restore 'StdErr')) -Secrets @($password)
                throw ('Restore failed: '+$detail)
            }
            $restored=Get-BackupDatabaseInventory -RepositoryRoot $repo -Database $target -Password $password -TimeoutMilliseconds $TimeoutMilliseconds
            $comparison=Compare-BackupInventory -Expected $manifest.inventory -Actual $restored
            if(!$comparison.Match){
                throw ('Restored content verification failed: '+($comparison.Differences -join '; '))
            }
            $verified=[pscustomobject][ordered]@{
                Action='VerifyRestore'
                Verified=$true
                ManifestPath=$manifestFull
                DumpSha256=$manifest.dumpSha256
                TargetDatabase=$target
                InventoryFingerprint=$manifest.inventory.fingerprint
                Tables=@($manifest.inventory.tables | ForEach-Object { [pscustomobject][ordered]@{ name=$_.name; rows=$_.rows } })
                Cleaned=$true
            }
        }catch{
            $primary=$_
        }finally{
            if($null -ne $dumpStream){try{$dumpStream.Dispose()}catch{}}
            if($created){
                if($safeDisposable){
                    $cleanup=Remove-BackupDisposableTarget -RepositoryRoot $repo -TargetDatabase $target -Password $password -Attempts $CleanupAttempts -DelayMilliseconds $CleanupDelayMilliseconds -TimeoutMilliseconds $TimeoutMilliseconds
                    if(![bool](Get-RecoveryField $cleanup 'Cleaned')){
                        $cleanupOk=$false
                        $cleanupDetail=[string](Get-RecoveryField $cleanup 'Detail')
                    }
                }else{
                    $cleanupOk=$false
                    $cleanupDetail='target was not positively established as a safe disposable target; preserved'
                }
            }
        }
        if($null -ne $primary){
            $message=[string]$primary.Exception.Message
            if(!$cleanupOk){
                $message+='; cleanup needed for '+$target
                if(![string]::IsNullOrEmpty($cleanupDetail)){$message+=' ('+$cleanupDetail+')'}
            }
            throw $message
        }
        if(!$cleanupOk){
            $message='Restore verified but cleanup needed for '+$target+'; inspect and remove only that disposable database'
            if(![string]::IsNullOrEmpty($cleanupDetail)){$message+=' ('+$cleanupDetail+')'}
            throw $message
        }
        return $verified
    }catch{
        $message=ConvertTo-BackupRedactedText -Text ([string]$_.Exception.Message) -Secrets @($password)
        throw $message
    }
}

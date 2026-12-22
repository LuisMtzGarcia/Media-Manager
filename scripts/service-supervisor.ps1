# Opt-in periodic Windows supervision for the managed Media Manager API and worker only.
# Dot-sourcing defines functions only and changes nothing.
# -Install registers a separate per-user Scheduled Task for this repository.
# -Status is read-only. -Uninstall removes only a task owned by this repository.
# -Pause/-Resume manage a durable marker checked before every supervision action.
# -Run performs one bounded supervision cycle: verified volume, startup lock,
# identity-checked adopt/start for API and worker only, with persistent cooldown.
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$Run,
    [switch]$Pause,
    [switch]$Resume,
    [int]$IntervalMinutes=2,
    [int]$WaitForVolumeSeconds=0,
    [int]$CooldownSeconds=120,
    [int]$MaxCooldownSeconds=1800,
    [int]$StartupLockTimeoutMilliseconds=1000,
    [string]$TaskName='MediaManager.ServiceSupervision',
    [string]$PauseReason=''
)
$ErrorActionPreference='Stop'
if(-not (Get-Command Get-RecoveryField -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\service-recovery.ps1"
}

function Get-ServiceSupervisionConfiguration {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot)
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    $runtime=Join-Path $root '.runtime'
    $scripts=Join-Path $root 'scripts'
    return [pscustomobject]@{
        RepositoryRoot=$root
        RuntimeDirectory=$runtime
        ScriptPath=(Join-Path $scripts 'service-supervisor.ps1')
        PauseFile=(Join-Path $runtime 'service-supervision.pause')
        StateFile=(Join-Path $runtime 'service-supervision.json')
        LogFile=(Join-Path $runtime 'service-supervision.log')
        ApiPidFile=(Join-Path $runtime 'api.pid')
        ApiOutputLog=(Join-Path $runtime 'api.log')
        ApiErrorLog=(Join-Path $runtime 'api-error.log')
        WorkerPidFile=(Join-Path $runtime 'worker.pid')
        WorkerOutputLog=(Join-Path $runtime 'worker.log')
        WorkerErrorLog=(Join-Path $runtime 'worker-error.log')
        ApiArguments='--env-file=.env dist/apps/manager/main.js api'
        WorkerArguments='--env-file=.env dist/apps/manager/main.js worker'
        ApiPort=3210
        ApiProbeUrl='http://127.0.0.1:3210/v1/diagnostics'
    }
}

function Assert-ServiceSupervisionCycleSettings {
    param(
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000
    )
    if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
    if($CooldownSeconds -lt 1 -or $CooldownSeconds -gt 86400){throw 'CooldownSeconds must be between 1 and 86400'}
    if($MaxCooldownSeconds -lt $CooldownSeconds -or $MaxCooldownSeconds -gt 604800){throw 'MaxCooldownSeconds must be between CooldownSeconds and 604800'}
    if($StartupLockTimeoutMilliseconds -lt 0 -or $StartupLockTimeoutMilliseconds -gt 60000){throw 'StartupLockTimeoutMilliseconds must be between 0 and 60000'}
}

function Resolve-ServiceSupervisionPowerShellPath {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{}
    )
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    $exists=Get-RecoveryAdapter $Adapters 'Exists' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $find=Get-RecoveryAdapter $Adapters 'FindPowerShell' { param() Get-Command pwsh.exe -ErrorAction SilentlyContinue | Select-Object -First 1 }
    $bundled=Join-Path (Join-Path $root '.tools') 'pwsh\pwsh.exe'
    if(& $exists $bundled){return $bundled}
    $found=$null
    try{$found=& $find}catch{$found=$null}
    if($null -ne $found){
        if($found -is [string]){return $found}
        if($null -ne $found.Source){return [string]$found.Source}
    }
    throw 'PowerShell 7 (pwsh.exe) was not found. Install pwsh or place it in .tools\pwsh before enabling service supervision.'
}

function Get-ServiceSupervisionTaskDefinition {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$UserId=$null,
        [string]$PowerShellPath=$null,
        [int]$IntervalMinutes=2,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){throw 'RepositoryRoot is required'}
    if([string]::IsNullOrWhiteSpace($TaskName)){throw 'TaskName is required'}
    if($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 1440){throw 'IntervalMinutes must be between 1 and 1440'}
    Assert-ServiceSupervisionCycleSettings -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    if([string]::IsNullOrWhiteSpace($UserId)){
        $UserId=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    }
    if([string]::IsNullOrWhiteSpace($UserId)){throw 'UserId is required'}
    if([string]::IsNullOrWhiteSpace($PowerShellPath)){
        $PowerShellPath=Resolve-ServiceSupervisionPowerShellPath -RepositoryRoot $root -Adapters $Adapters
    }
    $scriptPath=Join-Path (Join-Path $root 'scripts') 'service-supervisor.ps1'
    $arguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$scriptPath+'" -Run -IntervalMinutes '+$IntervalMinutes+' -WaitForVolumeSeconds '+$WaitForVolumeSeconds+' -CooldownSeconds '+$CooldownSeconds+' -MaxCooldownSeconds '+$MaxCooldownSeconds+' -StartupLockTimeoutMilliseconds '+$StartupLockTimeoutMilliseconds
    return [pscustomobject]@{
        TaskName=$TaskName
        UserId=$UserId
        Executable=$PowerShellPath
        Arguments=$arguments
        WorkingDirectory=$root
        ScriptPath=$scriptPath
        IntervalMinutes=$IntervalMinutes
        WaitForVolumeSeconds=$WaitForVolumeSeconds
        CooldownSeconds=$CooldownSeconds
        MaxCooldownSeconds=$MaxCooldownSeconds
        StartupLockTimeoutMilliseconds=$StartupLockTimeoutMilliseconds
        Trigger='Once'
        RepetitionIntervalMinutes=$IntervalMinutes
        RepetitionDurationDays=3650
        RunLevel='Limited'
        MultipleInstances='IgnoreNew'
        Description='Media Manager opt-in periodic supervision of the managed API and worker only (verified ExtHDD; locks, cooldown and durable pause).'
    }
}

function Test-ServiceSupervisionTaskOwned {
    param($Existing,[Parameter(Mandatory=$true)][string]$RepositoryRoot)
    if($null -eq $Existing){return $false}
    $arguments=[string](Get-RecoveryField $Existing 'Arguments')
    if([string]::IsNullOrWhiteSpace($arguments)){return $false}
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    $scriptPath=Join-Path (Join-Path $root 'scripts') 'service-supervisor.ps1'
    return ($arguments.IndexOf($scriptPath,[StringComparison]::OrdinalIgnoreCase) -ge 0)
}

function Test-ServiceSupervisionTaskMatch {
    param($Existing,$Definition)
    if($null -eq $Existing -or $null -eq $Definition){return $false}
    $execute=[string](Get-RecoveryField $Existing 'Execute')
    $arguments=[string](Get-RecoveryField $Existing 'Arguments')
    $workingDirectory=[string](Get-RecoveryField $Existing 'WorkingDirectory')
    if(-not (Test-RecoveryPathEqual $execute ([string]$Definition.Executable))){return $false}
    if(-not (Test-RecoveryPathEqual $workingDirectory ([string]$Definition.WorkingDirectory))){return $false}
    return [string]::Equals($arguments,[string]$Definition.Arguments,[StringComparison]::OrdinalIgnoreCase)
}

function Get-ServiceSupervisionNativeTask {
    param([Parameter(Mandatory=$true)][string]$Name)
    try{
        $task=Get-ScheduledTask -TaskName $Name -ErrorAction Stop
        $action=@($task.Actions)[0]
        return [pscustomobject]@{
            TaskName=[string]$task.TaskName
            Execute=[string]$action.Execute
            Arguments=[string]$action.Arguments
            WorkingDirectory=[string]$action.WorkingDirectory
            UserId=[string]$task.Principal.UserId
            State=[string]$task.State
        }
    }catch{return $null}
}

function Register-ServiceSupervisionNativeTask {
    param($Definition)
    $action=New-ScheduledTaskAction -Execute $Definition.Executable -Argument $Definition.Arguments -WorkingDirectory $Definition.WorkingDirectory
    $startAt=(Get-Date).AddMinutes(1)
    $trigger=New-ScheduledTaskTrigger -Once -At $startAt -RepetitionInterval (New-TimeSpan -Minutes $Definition.IntervalMinutes) -RepetitionDuration (New-TimeSpan -Days $Definition.RepetitionDurationDays)
    $principal=New-ScheduledTaskPrincipal -UserId $Definition.UserId -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
    Register-ScheduledTask -TaskName $Definition.TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description $Definition.Description -Force | Out-Null
}

function Unregister-ServiceSupervisionNativeTask {
    param([Parameter(Mandatory=$true)][string]$Name)
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
}

function Write-ServiceSupervisionTextFile {
    param(
        [Parameter(Mandatory=$true)][string]$Path,
        [Parameter(Mandatory=$true)][AllowEmptyString()][string]$Text
    )
    $directory=[IO.Path]::GetDirectoryName($Path)
    if([string]::IsNullOrEmpty($directory)){$directory='.'}
    if(!(Test-Path -LiteralPath $directory -PathType Container)){
        throw "Runtime directory missing for $Path"
    }
    $temp=Join-Path $directory ('.'+[IO.Path]::GetFileName($Path)+'.'+[guid]::NewGuid().ToString('N')+'.tmp')
    try{
        $encoding=New-Object System.Text.UTF8Encoding -ArgumentList @($false)
        [IO.File]::WriteAllText($temp,$Text,$encoding)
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

function Get-ServiceSupervisionUtcUnixSeconds {
    return [int64][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
}

function Test-ServiceSupervisionPaused {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{}
    )
    $config=Get-ServiceSupervisionConfiguration -RepositoryRoot $RepositoryRoot
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    return [bool](& $testPause $config.PauseFile)
}

function Set-ServiceSupervisionPause {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$Reason='',
        [hashtable]$Adapters=@{},
        [int]$LockTimeoutMilliseconds=30000
    )
    $config=Get-ServiceSupervisionConfiguration -RepositoryRoot $RepositoryRoot
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $lock=& $enterLock 'ServiceSupervision' $LockTimeoutMilliseconds
    if($null -eq $lock){throw 'Service supervision is busy; pause was not recorded'}
    try{
        $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
        if(& $testPause $config.PauseFile){
            return [pscustomobject]@{ Status='AlreadyPaused'; Paused=$true; PauseFile=$config.PauseFile }
        }
        $ensureRuntime=Get-RecoveryAdapter $Adapters 'EnsureRuntime' {
            param($directory)
            if(!(Test-Path -LiteralPath $directory -PathType Container)){
                New-Item -ItemType Directory -Path $directory -Force | Out-Null
            }
        }
        & $ensureRuntime $config.RuntimeDirectory
        $nowUnix=Get-RecoveryAdapter $Adapters 'NowUnixSeconds' ${function:Get-ServiceSupervisionUtcUnixSeconds}
        $nowSeconds=[int64](& $nowUnix)
        $document=[pscustomobject][ordered]@{
            schema='media-manager-service-supervision-pause-v1'
            pausedAtEpochSeconds=$nowSeconds
            reason=[string]$Reason
        }
        $text=ConvertTo-Json -InputObject $document -Compress
        $writePause=Get-RecoveryAdapter $Adapters 'WritePause' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
        & $writePause $config.PauseFile $text
        return [pscustomobject]@{ Status='Paused'; Paused=$true; PauseFile=$config.PauseFile }
    }finally{
        & $exitLock $lock
    }
}

function Clear-ServiceSupervisionPause {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{},
        [int]$LockTimeoutMilliseconds=30000
    )
    $config=Get-ServiceSupervisionConfiguration -RepositoryRoot $RepositoryRoot
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $lock=& $enterLock 'ServiceSupervision' $LockTimeoutMilliseconds
    if($null -eq $lock){throw 'Service supervision is busy; resume was not recorded'}
    try{
        $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
        if(-not (& $testPause $config.PauseFile)){
            return [pscustomobject]@{ Status='NotPaused'; Paused=$false; PauseFile=$config.PauseFile }
        }
        $removePause=Get-RecoveryAdapter $Adapters 'RemovePause' {
            param($path)
            if(Test-Path -LiteralPath $path -PathType Leaf){Remove-Item -LiteralPath $path -Force}
        }
        & $removePause $config.PauseFile
        return [pscustomobject]@{ Status='Resumed'; Paused=$false; PauseFile=$config.PauseFile }
    }finally{
        & $exitLock $lock
    }
}

function Get-ServiceSupervisionStatus {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [hashtable]$Adapters=@{}
    )
    $config=Get-ServiceSupervisionConfiguration -RepositoryRoot $RepositoryRoot
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $existing=& $getTask $TaskName
    $paused=Test-ServiceSupervisionPaused -RepositoryRoot $RepositoryRoot -Adapters $Adapters
    if($null -eq $existing){
        return [pscustomobject]@{
            Exists=$false
            Owned=$false
            TaskName=$TaskName
            Execute=$null
            Arguments=$null
            WorkingDirectory=$null
            UserId=$null
            State=$null
            Paused=$paused
            PauseFile=$config.PauseFile
        }
    }
    return [pscustomobject]@{
        Exists=$true
        Owned=(Test-ServiceSupervisionTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)
        TaskName=$TaskName
        Execute=[string](Get-RecoveryField $existing 'Execute')
        Arguments=[string](Get-RecoveryField $existing 'Arguments')
        WorkingDirectory=[string](Get-RecoveryField $existing 'WorkingDirectory')
        UserId=[string](Get-RecoveryField $existing 'UserId')
        State=[string](Get-RecoveryField $existing 'State')
        Paused=$paused
        PauseFile=$config.PauseFile
    }
}

function Register-ServiceSupervisionTask {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$UserId=$null,
        [string]$PowerShellPath=$null,
        [int]$IntervalMinutes=2,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $register=Get-RecoveryAdapter $Adapters 'RegisterTask' { param($definition) Register-ServiceSupervisionNativeTask -Definition $definition }
    $definition=Get-ServiceSupervisionTaskDefinition -RepositoryRoot $RepositoryRoot -TaskName $TaskName -UserId $UserId -PowerShellPath $PowerShellPath -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -Adapters $Adapters
    $existing=& $getTask $TaskName
    if($null -ne $existing){
        if(-not (Test-ServiceSupervisionTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)){
            throw "Scheduled task $TaskName exists but is not owned by this repository; preserving existing task"
        }
        if(Test-ServiceSupervisionTaskMatch -Existing $existing -Definition $definition){
            return [pscustomobject]@{ Status='Unchanged'; TaskName=$TaskName; Definition=$definition; Registered=$false }
        }
        & $register $definition
        return [pscustomobject]@{ Status='Updated'; TaskName=$TaskName; Definition=$definition; Registered=$true }
    }
    & $register $definition
    return [pscustomobject]@{ Status='Installed'; TaskName=$TaskName; Definition=$definition; Registered=$true }
}

function Unregister-ServiceSupervisionTask {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $unregister=Get-RecoveryAdapter $Adapters 'UnregisterTask' { param($name) Unregister-ServiceSupervisionNativeTask -Name $name }
    $existing=& $getTask $TaskName
    if($null -eq $existing){
        return [pscustomobject]@{ Status='Absent'; TaskName=$TaskName; Removed=$false }
    }
    if(-not (Test-ServiceSupervisionTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)){
        throw "Scheduled task $TaskName is not owned by this repository; preserving existing task"
    }
    & $unregister $TaskName
    return [pscustomobject]@{ Status='Removed'; TaskName=$TaskName; Removed=$true }
}

function New-ServiceSupervisionState {
    return @{
        updatedAtEpochSeconds=[int64]0
        services=@{
            api=@{ failures=0; nextAttemptEpochSeconds=[int64]0 }
            worker=@{ failures=0; nextAttemptEpochSeconds=[int64]0 }
        }
    }
}

function ConvertFrom-ServiceSupervisionState {
    param([AllowNull()][AllowEmptyString()][string]$Json)
    $state=New-ServiceSupervisionState
    if([string]::IsNullOrWhiteSpace($Json)){return $state}
    $parsed=$null
    try{$parsed=ConvertFrom-Json -InputObject $Json -ErrorAction Stop}catch{return $state}
    if($null -eq $parsed){return $state}
    if([string](Get-RecoveryField $parsed 'schema') -cne 'media-manager-service-supervision-v1'){return $state}
    $services=Get-RecoveryField $parsed 'services'
    if($null -eq $services){return $state}
    foreach($name in @('api','worker')){
        $entry=Get-RecoveryField $services $name
        if($null -eq $entry){continue}
        $failuresRaw=Get-RecoveryField $entry 'failures'
        $nextRaw=Get-RecoveryField $entry 'nextAttemptEpochSeconds'
        $failures=0
        $next=[int64]0
        if($null -ne $failuresRaw){
            try{$parsedFailures=[int]$failuresRaw}catch{$parsedFailures=-1}
            if($parsedFailures -ge 0 -and $parsedFailures -le 1000){$failures=$parsedFailures}
        }
        if($null -ne $nextRaw){
            try{$parsedNext=[int64]$nextRaw}catch{$parsedNext=-1}
            if($parsedNext -ge 0){$next=$parsedNext}
        }
        $state.services[$name].failures=$failures
        $state.services[$name].nextAttemptEpochSeconds=$next
    }
    return $state
}

function ConvertTo-ServiceSupervisionStateJson {
    param([Parameter(Mandatory=$true)]$State)
    $servicesOrdered=[ordered]@{}
    foreach($name in @('api','worker')){
        $entry=$State.services[$name]
        $servicesOrdered[$name]=[pscustomobject][ordered]@{
            failures=[int]$entry.failures
            nextAttemptEpochSeconds=[int64]$entry.nextAttemptEpochSeconds
        }
    }
    $document=[pscustomobject][ordered]@{
        schema='media-manager-service-supervision-v1'
        updatedAtEpochSeconds=[int64]$State.updatedAtEpochSeconds
        services=$servicesOrdered
    }
    return (ConvertTo-Json -InputObject $document -Depth 6 -Compress)
}

function Get-ServiceSupervisionBackoffSeconds {
    param(
        [Parameter(Mandatory=$true)][int]$Failures,
        [int]$BaseCooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800
    )
    if($Failures -lt 1){throw 'Failures must be at least 1'}
    if($BaseCooldownSeconds -lt 1 -or $MaxCooldownSeconds -lt $BaseCooldownSeconds){throw 'Invalid cooldown settings'}
    $seconds=[int64]$BaseCooldownSeconds
    for($index=1;$index -lt $Failures;$index++){
        if($seconds -ge $MaxCooldownSeconds){break}
        $seconds=[Math]::Min([int64]$MaxCooldownSeconds,($seconds*2))
    }
    return [int]$seconds
}

function Invoke-ServiceSupervision {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){throw 'RepositoryRoot is required'}
    Assert-ServiceSupervisionCycleSettings -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
    $config=Get-ServiceSupervisionConfiguration -RepositoryRoot $RepositoryRoot
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $supervisorLock=& $enterLock 'ServiceSupervision' 0
    if($null -eq $supervisorLock){
        return [pscustomobject]@{ Status='Busy'; Paused=$false; Services=@(); VolumeAttempts=0 }
    }
    try{
        if(& $testPause $config.PauseFile){
            return [pscustomobject]@{ Status='Paused'; Paused=$true; Services=@(); VolumeAttempts=0 }
        }
        $startupLock=& $enterLock 'startup' $StartupLockTimeoutMilliseconds
        if($null -eq $startupLock){
            return [pscustomobject]@{ Status='StartupBusy'; Paused=$false; Services=@(); VolumeAttempts=0 }
        }
        try{
            if(& $testPause $config.PauseFile){
                return [pscustomobject]@{ Status='Paused'; Paused=$true; Services=@(); VolumeAttempts=0 }
            }
            $verifyVolume=Get-RecoveryAdapter $Adapters 'VerifyVolume' {
                param($root)
                & (Join-Path (Join-Path $root 'scripts') 'volume.ps1') | Out-Null
                return $true
            }
            $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
            $verifyAttempt={ param($attempt) & $verifyVolume $config.RepositoryRoot }.GetNewClosure()
            $volumeWait=Wait-RecoveryVolume -Verify $verifyAttempt -WaitSeconds $WaitForVolumeSeconds -IntervalSeconds 5 -Sleep $sleep
            if(-not $volumeWait.Ready){
                $detail=[string]$volumeWait.Detail
                $message="Storage volume not verified after $WaitForVolumeSeconds seconds: $detail"
                [Console]::Error.WriteLine($message)
                throw $message
            }
            if(& $testPause $config.PauseFile){
                return [pscustomobject]@{ Status='Paused'; Paused=$true; Services=@(); VolumeAttempts=[int]$volumeWait.Attempts }
            }
            $resolveNode=Get-RecoveryAdapter $Adapters 'ResolveNodePath' {
                param($root)
                $bundled=Join-Path (Join-Path $root '.tools') 'node-v24.24.0-win-x64\node.exe'
                if(Test-Path -LiteralPath $bundled -PathType Leaf){
                    return (Resolve-Path -LiteralPath $bundled -ErrorAction Stop).Path
                }
                $found=Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
                if($null -ne $found){
                    if($found -is [string]){return $found}
                    if($null -ne $found.Source){return [string]$found.Source}
                }
                throw 'Node.js was not found. Run scripts\bootstrap.ps1 before enabling service supervision.'
            }
            $nodePath=[string](& $resolveNode $config.RepositoryRoot)
            $ensureRuntime=Get-RecoveryAdapter $Adapters 'EnsureRuntime' {
                param($directory)
                if(!(Test-Path -LiteralPath $directory -PathType Container)){
                    New-Item -ItemType Directory -Path $directory -Force | Out-Null
                }
            }
            & $ensureRuntime $config.RuntimeDirectory
            $readState=Get-RecoveryAdapter $Adapters 'ReadState' {
                param($path)
                if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
                try{return [IO.File]::ReadAllText($path)}catch{return $null}
            }
            $writeState=Get-RecoveryAdapter $Adapters 'WriteState' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
            $nowUnix=Get-RecoveryAdapter $Adapters 'NowUnixSeconds' ${function:Get-ServiceSupervisionUtcUnixSeconds}
            $nowSeconds=[int64](& $nowUnix)
            $log=Get-RecoveryAdapter $Adapters 'Log' ({
                param([string]$message)
                try{
                    $line=(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')+' '+$message
                    Add-Content -LiteralPath $config.LogFile -Value $line -Encoding UTF8
                }catch{}
            }).GetNewClosure()
            $rawState=& $readState $config.StateFile
            $state=ConvertFrom-ServiceSupervisionState -Json ([string]$rawState)
            $workingDirectory=$config.RepositoryRoot
            $nodePathLocal=$nodePath
            $startProcess=Get-RecoveryAdapter $Adapters 'StartProcess' ({
                param($service)
                Start-Process -FilePath $nodePathLocal -ArgumentList $service.Arguments -WorkingDirectory $workingDirectory -WindowStyle Hidden -RedirectStandardOutput $service.OutputLog -RedirectStandardError $service.ErrorLog -PassThru
            }.GetNewClosure())
            $testApi=Get-RecoveryAdapter $Adapters 'TestApi' {
                param($url)
                return (Test-RecoveryHttpStatus -Url $url -AllowedStatusCodes @(200,401) -TimeoutSeconds 3)
            }
            $definitions=@(
                [pscustomobject]@{
                    Name='api'
                    Port=$config.ApiPort
                    Arguments=$config.ApiArguments
                    PidFile=$config.ApiPidFile
                    OutputLog=$config.ApiOutputLog
                    ErrorLog=$config.ApiErrorLog
                    UseProbe=$true
                    ProbeUrl=$config.ApiProbeUrl
                    StartupAttempts=40
                    StartupDelayMilliseconds=500
                    ConsecutiveSuccesses=1
                },
                [pscustomobject]@{
                    Name='worker'
                    Port=0
                    Arguments=$config.WorkerArguments
                    PidFile=$config.WorkerPidFile
                    OutputLog=$config.WorkerOutputLog
                    ErrorLog=$config.WorkerErrorLog
                    UseProbe=$false
                    ProbeUrl=$null
                    StartupAttempts=5
                    StartupDelayMilliseconds=600
                    ConsecutiveSuccesses=3
                }
            )
            $results=New-Object System.Collections.ArrayList
            $stateChanged=$false
            $anyFailure=$false
            $anyRecovery=$false
            $anyPaused=$false
            foreach($service in $definitions){
                if(& $testPause $config.PauseFile){
                    $anyPaused=$true
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status='Paused'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error=$null
                        CooldownUntilEpochSeconds=$null
                    })
                    continue
                }
                $serviceState=$state.services[$service.Name]
                $nextAttempt=[int64]$serviceState.nextAttemptEpochSeconds
                if($nowSeconds -lt $nextAttempt){
                    $anyFailure=$true
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status='Cooldown'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error=$null
                        CooldownUntilEpochSeconds=$nextAttempt
                    })
                    continue
                }
                $serviceCopy=$service
                $start=({ param() & $startProcess $serviceCopy }).GetNewClosure()
                $serviceParams=@{
                    Name=$service.Name
                    Port=[int]$service.Port
                    ExpectedPath=$nodePath
                    RequiredTokens=@([string]$service.Arguments)
                    PidFile=$service.PidFile
                    Start=$start
                    StartupAttempts=[int]$service.StartupAttempts
                    StartupDelayMilliseconds=[int]$service.StartupDelayMilliseconds
                    ConsecutiveSuccesses=[int]$service.ConsecutiveSuccesses
                    Adapters=$Adapters
                }
                if($service.UseProbe){
                    $probeUrl=$service.ProbeUrl
                    $serviceParams['Probe']=({ param() & $testApi $probeUrl }).GetNewClosure()
                }
                try{
                    $outcome=Start-RecoveryService @serviceParams
                    $hadFailure=([int]$serviceState.failures -gt 0 -or [int64]$serviceState.nextAttemptEpochSeconds -gt 0)
                    if($hadFailure){
                        $serviceState.failures=0
                        $serviceState.nextAttemptEpochSeconds=[int64]0
                        $stateChanged=$true
                    }
                    if($outcome.Status -eq 'Started' -or $outcome.Status -eq 'Recovered'){
                        $anyRecovery=$true
                        & $log ($service.Name+' '+([string]$outcome.Status).ToLowerInvariant()+' (PID '+[int]$outcome.ProcessId+').')
                    }elseif($outcome.Status -eq 'Adopted' -and $hadFailure){
                        & $log ($service.Name+' healthy again; cleared previous backoff.')
                    }
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status=[string]$outcome.Status
                        ProcessId=[int]$outcome.ProcessId
                        Started=[bool]$outcome.Started
                        Healthy=[bool]$outcome.Healthy
                        PidRepaired=[bool]$outcome.PidRepaired
                        Recovered=[bool]$outcome.Recovered
                        Attempts=[int]$outcome.Attempts
                        Error=$null
                        CooldownUntilEpochSeconds=$null
                    })
                }catch{
                    $errorMessage=[string]$_.Exception.Message
                    $failures=[int]$serviceState.failures + 1
                    $backoff=Get-ServiceSupervisionBackoffSeconds -Failures $failures -BaseCooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds
                    $until=[int64]$nowSeconds + [int64]$backoff
                    $serviceState.failures=$failures
                    $serviceState.nextAttemptEpochSeconds=$until
                    $stateChanged=$true
                    $anyFailure=$true
                    & $log ($service.Name+' supervision failed: '+$errorMessage+'; backoff '+$backoff+'s.')
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status='Failed'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error=$errorMessage
                        CooldownUntilEpochSeconds=$until
                    })
                }
            }
            if($stateChanged){
                $state.updatedAtEpochSeconds=$nowSeconds
                $stateJson=ConvertTo-ServiceSupervisionStateJson -State $state
                & $writeState $config.StateFile $stateJson
            }
            $status='Ready'
            if($anyFailure){$status='Degraded'}
            elseif($anyPaused){$status='Paused'}
            elseif($anyRecovery){$status='Recovered'}
            return [pscustomobject]@{
                Status=$status
                Paused=[bool]$anyPaused
                Services=@($results.ToArray())
                VolumeAttempts=[int]$volumeWait.Attempts
            }
        }finally{
            & $exitLock $startupLock
        }
    }finally{
        & $exitLock $supervisorLock
    }
}

function Invoke-ServiceSupervisionMain {
    param(
        [switch]$Install,
        [switch]$Uninstall,
        [switch]$Status,
        [switch]$Run,
        [switch]$Pause,
        [switch]$Resume,
        [int]$IntervalMinutes=2,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$PauseReason=''
    )
    $repositoryRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    $actionCount=0
    foreach($flag in @($Install,$Uninstall,$Status,$Run,$Pause,$Resume)){
        if([bool]$flag){$actionCount++}
    }
    if($actionCount -gt 1){throw 'Choose only one of -Install, -Uninstall, -Status, -Run, -Pause or -Resume.'}
    if($actionCount -eq 0){$Status=$true}
    if($Status){
        $info=Get-ServiceSupervisionStatus -RepositoryRoot $repositoryRoot -TaskName $TaskName
        if(-not $info.Exists){
            Write-Output ("Service supervision task '"+$TaskName+"' is not registered (opt-in remains off).")
        }else{
            Write-Output ("Service supervision task '"+$TaskName+"' is registered: "+$info.State)
            Write-Output ("  Owned: "+$info.Owned)
            Write-Output ("  Execute: "+$info.Execute)
            Write-Output ("  Arguments: "+$info.Arguments)
            Write-Output ("  WorkingDirectory: "+$info.WorkingDirectory)
            Write-Output ("  UserId: "+$info.UserId)
        }
        Write-Output ("  Paused: "+([string]$info.Paused)+" ("+$info.PauseFile+")")
        return
    }
    if($Pause){
        $result=Set-ServiceSupervisionPause -RepositoryRoot $repositoryRoot -Reason $PauseReason
        Write-Output ("Service supervision pause: "+$result.Status+" ("+$result.PauseFile+")")
        return
    }
    if($Resume){
        $result=Clear-ServiceSupervisionPause -RepositoryRoot $repositoryRoot
        Write-Output ("Service supervision resume: "+$result.Status)
        return
    }
    if($Install){
        $result=Register-ServiceSupervisionTask -RepositoryRoot $repositoryRoot -TaskName $TaskName -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
        Write-Output ("Service supervision task '"+$result.TaskName+"': "+$result.Status)
        return
    }
    if($Uninstall){
        $result=Unregister-ServiceSupervisionTask -RepositoryRoot $repositoryRoot -TaskName $TaskName
        Write-Output ("Service supervision task '"+$TaskName+"': "+$result.Status)
        return
    }
    if($Run){
        Set-Location $repositoryRoot
        $result=Invoke-ServiceSupervision -RepositoryRoot $repositoryRoot -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
        $parts=@()
        foreach($service in @($result.Services)){
            $detail=[string]$service.Status
            if($null -ne $service.ProcessId){$detail+=' (PID '+[int]$service.ProcessId+')'}
            if($service.Status -eq 'Failed'){$detail+=': '+[string]$service.Error}
            $parts+=([string]$service.Name+'='+$detail)
        }
        Write-Output ("Service supervision "+$result.Status+": "+($parts -join ', '))
        if($result.Status -eq 'Degraded'){exit 1}
        return
    }
}

if($MyInvocation.InvocationName -ne '.'){
    Invoke-ServiceSupervisionMain -Install:$Install -Uninstall:$Uninstall -Status:$Status -Run:$Run -Pause:$Pause -Resume:$Resume -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -TaskName $TaskName -PauseReason $PauseReason
}

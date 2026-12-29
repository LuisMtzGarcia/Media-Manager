# Opt-in Windows sign-in startup for Media Manager.
# Dot-sourcing defines functions only and changes nothing.
# -Install registers one per-user Scheduled Task (AtLogOn) for this repository.
# -Status is read-only. -Uninstall removes only a task owned by this repository.
# -Run is the non-interactive launcher: bounded volume verification, then idempotent
# service startup with bounded retries. start.ps1 starts web chat automatically
# when WEB_CHAT_ORIGIN is configured. The Komga LAN relay stays off unless
# -IncludeKomgaRelay is explicitly passed (and stored in the task arguments).
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$Run,
    [switch]$IncludeKomgaRelay,
    [int]$WaitForVolumeSeconds=180,
    [int]$StartupAttempts=2,
    [int]$RetryDelaySeconds=20,
    [string]$TaskName='MediaManager.UnattendedStartup'
)
$ErrorActionPreference='Stop'
if(-not (Get-Command Get-RecoveryField -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\service-recovery.ps1"
}

function Resolve-UnattendedPowerShellPath {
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
    throw 'PowerShell 7 (pwsh.exe) was not found. Install pwsh or place it in .tools\pwsh before enabling unattended startup.'
}

function Get-UnattendedStartupDefinition {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.UnattendedStartup',
        [string]$UserId=$null,
        [string]$PowerShellPath=$null,
        [switch]$IncludeKomgaRelay,
        [int]$WaitForVolumeSeconds=180,
        [int]$StartupAttempts=2,
        [int]$RetryDelaySeconds=20,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){throw 'RepositoryRoot is required'}
    if([string]::IsNullOrWhiteSpace($TaskName)){throw 'TaskName is required'}
    if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
    if($StartupAttempts -lt 1 -or $StartupAttempts -gt 10){throw 'StartupAttempts must be between 1 and 10'}
    if($RetryDelaySeconds -lt 0 -or $RetryDelaySeconds -gt 3600){throw 'RetryDelaySeconds must be between 0 and 3600'}
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    if([string]::IsNullOrWhiteSpace($UserId)){
        $UserId=[Security.Principal.WindowsIdentity]::GetCurrent().Name
    }
    if([string]::IsNullOrWhiteSpace($UserId)){throw 'UserId is required'}
    if([string]::IsNullOrWhiteSpace($PowerShellPath)){
        $PowerShellPath=Resolve-UnattendedPowerShellPath -RepositoryRoot $root -Adapters $Adapters
    }
    $scriptPath=Join-Path (Join-Path $root 'scripts') 'unattended-startup.ps1'
    $arguments='-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "'+$scriptPath+'" -Run -WaitForVolumeSeconds '+$WaitForVolumeSeconds+' -StartupAttempts '+$StartupAttempts+' -RetryDelaySeconds '+$RetryDelaySeconds
    if($IncludeKomgaRelay.IsPresent){$arguments+=' -IncludeKomgaRelay'}
    return [pscustomobject]@{
        TaskName=$TaskName
        UserId=$UserId
        Executable=$PowerShellPath
        Arguments=$arguments
        WorkingDirectory=$root
        ScriptPath=$scriptPath
        IncludeKomgaRelay=$IncludeKomgaRelay.IsPresent
        WaitForVolumeSeconds=$WaitForVolumeSeconds
        StartupAttempts=$StartupAttempts
        RetryDelaySeconds=$RetryDelaySeconds
        Trigger='AtLogOn'
        RunLevel='Limited'
        MultipleInstances='IgnoreNew'
        Description='Media Manager opt-in sign-in startup (verified ExtHDD before writes; bounded retries).'
    }
}

function Test-UnattendedStartupTaskOwned {
    param($Existing,[Parameter(Mandatory=$true)][string]$RepositoryRoot)
    if($null -eq $Existing){return $false}
    $actions=Get-RecoveryField $Existing 'Actions'
    $execute=[string](Get-RecoveryField $Existing 'Execute')
    $arguments=[string](Get-RecoveryField $Existing 'Arguments')
    if($null -ne $actions){
        $list=@($actions | Where-Object { $null -ne $_ })
        if($list.Count -ne 1){return $false}
        $execute=[string](Get-RecoveryField $list[0] 'Execute')
        $arguments=[string](Get-RecoveryField $list[0] 'Arguments')
    }
    if([string]::IsNullOrWhiteSpace($execute) -or [string]::IsNullOrWhiteSpace($arguments)){return $false}
    $leaf=[IO.Path]::GetFileName($execute)
    if($leaf -ine 'pwsh.exe' -and $leaf -ine 'powershell.exe'){return $false}
    $root=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    $scriptPath=Join-Path (Join-Path $root 'scripts') 'unattended-startup.ps1'
    if(Test-RecoveryScriptInvocation -Arguments $arguments -ScriptPath $scriptPath){return $true}
    $resourceRoot=$null
    try{$resourceRoot=Get-RecoveryResourceRoot -RepositoryRoot $root}catch{
        $canonical=Get-RecoveryCanonicalPathOrFull $root
        $parent=[IO.Path]::GetDirectoryName($canonical)
        if(-not [string]::IsNullOrEmpty($parent) -and [IO.Path]::GetFileName($parent) -ieq '.data'){$resourceRoot=[IO.Path]::GetDirectoryName($parent)}else{$resourceRoot=$canonical}
    }
    if(-not (Test-RecoveryPathEqual $resourceRoot $root)){
        $resourceScript=Join-Path (Join-Path $resourceRoot 'scripts') 'unattended-startup.ps1'
        if(Test-RecoveryScriptInvocation -Arguments $arguments -ScriptPath $resourceScript){return $true}
    }
    return $false
}

function Test-UnattendedStartupTaskMatch {
    param($Existing,$Definition)
    if($null -eq $Existing -or $null -eq $Definition){return $false}
    $execute=[string](Get-RecoveryField $Existing 'Execute')
    $arguments=[string](Get-RecoveryField $Existing 'Arguments')
    $workingDirectory=[string](Get-RecoveryField $Existing 'WorkingDirectory')
    if(-not (Test-RecoveryPathEqual $execute ([string]$Definition.Executable))){return $false}
    if(-not (Test-RecoveryPathEqual $workingDirectory ([string]$Definition.WorkingDirectory))){return $false}
    return [string]::Equals($arguments,[string]$Definition.Arguments,[StringComparison]::OrdinalIgnoreCase)
}

function Get-UnattendedStartupStatus {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.UnattendedStartup',
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' {
        param($name)
        try{
            $task=Get-ScheduledTask -TaskName $name -ErrorAction Stop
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
    $existing=& $getTask $TaskName
    if($null -eq $existing){
        return [pscustomobject]@{ Exists=$false; Owned=$false; TaskName=$TaskName; Execute=$null; Arguments=$null; WorkingDirectory=$null; UserId=$null; State=$null }
    }
    return [pscustomobject]@{
        Exists=$true
        Owned=(Test-UnattendedStartupTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)
        TaskName=$TaskName
        Execute=[string](Get-RecoveryField $existing 'Execute')
        Arguments=[string](Get-RecoveryField $existing 'Arguments')
        WorkingDirectory=[string](Get-RecoveryField $existing 'WorkingDirectory')
        UserId=[string](Get-RecoveryField $existing 'UserId')
        State=[string](Get-RecoveryField $existing 'State')
    }
}

function Register-UnattendedStartupTask {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.UnattendedStartup',
        [string]$UserId=$null,
        [string]$PowerShellPath=$null,
        [switch]$IncludeKomgaRelay,
        [int]$WaitForVolumeSeconds=180,
        [int]$StartupAttempts=2,
        [int]$RetryDelaySeconds=20,
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' {
        param($name)
        try{
            $task=Get-ScheduledTask -TaskName $name -ErrorAction Stop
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
    $register=Get-RecoveryAdapter $Adapters 'RegisterTask' {
        param($definition)
        $action=New-ScheduledTaskAction -Execute $definition.Executable -Argument $definition.Arguments -WorkingDirectory $definition.WorkingDirectory
        $trigger=New-ScheduledTaskTrigger -AtLogOn -User $definition.UserId
        $principal=New-ScheduledTaskPrincipal -UserId $definition.UserId -LogonType Interactive -RunLevel Limited
        $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew
        Register-ScheduledTask -TaskName $definition.TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description $definition.Description -Force | Out-Null
    }
    $definition=Get-UnattendedStartupDefinition -RepositoryRoot $RepositoryRoot -TaskName $TaskName -UserId $UserId -PowerShellPath $PowerShellPath -IncludeKomgaRelay:$IncludeKomgaRelay -WaitForVolumeSeconds $WaitForVolumeSeconds -StartupAttempts $StartupAttempts -RetryDelaySeconds $RetryDelaySeconds -Adapters $Adapters
    $existing=& $getTask $TaskName
    if($null -ne $existing){
        if(-not (Test-UnattendedStartupTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)){
            throw "Scheduled task $TaskName exists but is not owned by this repository; preserving existing task"
        }
        if(Test-UnattendedStartupTaskMatch -Existing $existing -Definition $definition){
            return [pscustomobject]@{ Status='Unchanged'; TaskName=$TaskName; Definition=$definition; Registered=$false }
        }
        & $register $definition
        return [pscustomobject]@{ Status='Updated'; TaskName=$TaskName; Definition=$definition; Registered=$true }
    }
    & $register $definition
    return [pscustomobject]@{ Status='Installed'; TaskName=$TaskName; Definition=$definition; Registered=$true }
}

function Unregister-UnattendedStartupTask {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [string]$TaskName='MediaManager.UnattendedStartup',
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' {
        param($name)
        try{
            $task=Get-ScheduledTask -TaskName $name -ErrorAction Stop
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
    $unregister=Get-RecoveryAdapter $Adapters 'UnregisterTask' {
        param($name)
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
    }
    $existing=& $getTask $TaskName
    if($null -eq $existing){
        return [pscustomobject]@{ Status='Absent'; TaskName=$TaskName; Removed=$false }
    }
    if(-not (Test-UnattendedStartupTaskOwned -Existing $existing -RepositoryRoot $RepositoryRoot)){
        throw "Scheduled task $TaskName is not owned by this repository; preserving existing task"
    }
    & $unregister $TaskName
    return [pscustomobject]@{ Status='Removed'; TaskName=$TaskName; Removed=$true }
}

function Invoke-UnattendedStartup {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [int]$WaitForVolumeSeconds=180,
        [int]$StartupAttempts=2,
        [int]$RetryDelaySeconds=20,
        [switch]$IncludeKomgaRelay,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){throw 'RepositoryRoot is required'}
    if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
    if($StartupAttempts -lt 1 -or $StartupAttempts -gt 10){throw 'StartupAttempts must be between 1 and 10'}
    if($RetryDelaySeconds -lt 0 -or $RetryDelaySeconds -gt 3600){throw 'RetryDelaySeconds must be between 0 and 3600'}
    $requestedRoot=$RepositoryRoot.TrimEnd([char[]]@('\','/'))
    $resolveDeploymentRoot=Get-RecoveryAdapter $Adapters 'ResolveDeploymentRoot' {
        param($path)
        return (Resolve-RecoveryPinnedSnapshotRoot -RepositoryRoot $path -Adapters $Adapters)
    }
    $resolvedRoot=$null
    try{$resolvedRoot=[string](& $resolveDeploymentRoot $requestedRoot)}catch{
        throw "Deployment root unavailable: $($_.Exception.Message)"
    }
    if([string]::IsNullOrWhiteSpace($resolvedRoot)){throw "Deployment root unavailable: $requestedRoot"}
    $root=$resolvedRoot.TrimEnd([char[]]@('\','/'))
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name) Enter-RecoveryLock -Name $name -TimeoutMilliseconds 5000 }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $verifyVolume=Get-RecoveryAdapter $Adapters 'VerifyVolume' {
        param($path)
        & (Join-Path (Join-Path $path 'scripts') 'volume.ps1') | Out-Null
        return $true
    }
    $startServices=Get-RecoveryAdapter $Adapters 'StartServices' {
        param($path,$options)
        $startParams=@{}
        if($options.ContainsKey('IncludeKomgaRelay') -and $options['IncludeKomgaRelay']){$startParams['IncludeKomgaRelay']=$true}
        & (Join-Path (Join-Path $path 'scripts') 'start.ps1') @startParams
    }
    $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
    $logPath=Join-Path (Join-Path $root '.runtime') 'unattended-startup.log'
    $log=Get-RecoveryAdapter $Adapters 'Log' ({
        param([string]$message)
        try{
            $directory=Split-Path -Parent $logPath
            if(![string]::IsNullOrWhiteSpace($directory) -and !(Test-Path -LiteralPath $directory -PathType Container)){
                New-Item -ItemType Directory -Path $directory -Force | Out-Null
            }
            $line=(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')+' '+$message
            Add-Content -LiteralPath $logPath -Value $line -Encoding UTF8
        }catch{}
    }).GetNewClosure()
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $testStopped=Get-RecoveryAdapter $Adapters 'TestStopped' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $testPeriodicTask=Get-RecoveryAdapter $Adapters 'TestPeriodicSupervisionTask' {
        try{
            $task=Get-ScheduledTask -TaskName 'MediaManager.ServiceSupervision' -ErrorAction Stop
            if($null -eq $task){return $false}
            if([string]$task.State -ieq 'Disabled'){return $false}
            return $true
        }catch{return $false}
    }
    $runtimeDirectory=Join-Path $root '.runtime'
    $pauseMarker=Join-Path $runtimeDirectory 'service-supervision.pause'
    $stoppedMarker=Join-Path $runtimeDirectory 'service-supervision.stopped'
    if(& $testPause $pauseMarker){
        & $log 'Service supervision is paused (service-supervision.pause); skipping unattended startup without starting services.'
        return [pscustomobject]@{ Status='Paused'; Attempts=0; VolumeAttempts=0; IncludeKomgaRelay=$IncludeKomgaRelay.IsPresent; WebChatConfigured=$false; Error=$null }
    }
    if(& $testStopped $stoppedMarker){
        & $log 'Service supervision was manually stopped (service-supervision.stopped); skipping unattended startup without starting services.'
        return [pscustomobject]@{ Status='Stopped'; Attempts=0; VolumeAttempts=0; IncludeKomgaRelay=$IncludeKomgaRelay.IsPresent; WebChatConfigured=$false; Error=$null }
    }
    if(& $testPeriodicTask){
        & $log 'Periodic supervision task MediaManager.ServiceSupervision is installed; skipping unattended startup to avoid a double start.'
        return [pscustomobject]@{ Status='Skipped'; Attempts=0; VolumeAttempts=0; IncludeKomgaRelay=$IncludeKomgaRelay.IsPresent; WebChatConfigured=$false; Error=$null }
    }
    $lock=& $enterLock 'UnattendedStartup'
    if($null -eq $lock){throw 'Unattended startup is already in progress'}
    try{
        $verifyAttempt={ param($attempt) & $verifyVolume $root }.GetNewClosure()
        $volumeWait=Wait-RecoveryVolume -Verify $verifyAttempt -WaitSeconds $WaitForVolumeSeconds -IntervalSeconds 5 -Sleep $sleep
        if(-not $volumeWait.Ready){
            $detail=[string]$volumeWait.Detail
            $message="Storage volume not verified after $WaitForVolumeSeconds seconds: $detail"
            [Console]::Error.WriteLine($message)
            throw $message
        }
        $webChatConfigured=Test-RecoveryWebChatConfigured -DeploymentRoot $root
        & $log ("Volume verified after $($volumeWait.Attempts) attempt(s); starting services (webChatConfigured=$webChatConfigured).")
        $lastError=$null
        for($attempt=1;$attempt -le $StartupAttempts;$attempt++){
            try{
                $options=@{}
                if($IncludeKomgaRelay.IsPresent){$options['IncludeKomgaRelay']=$true}
                & $startServices $root $options
                $lastError=$null
                & $log "Startup succeeded on attempt $attempt (includeKomgaRelay=$($IncludeKomgaRelay.IsPresent))."
                return [pscustomobject]@{
                    Status='Ready'
                    Attempts=$attempt
                    VolumeAttempts=$volumeWait.Attempts
                    IncludeKomgaRelay=$IncludeKomgaRelay.IsPresent
                    WebChatConfigured=$webChatConfigured
                    Error=$null
                }
            }catch{
                $lastError=$_.Exception.Message
                & $log "Startup attempt $attempt failed: $lastError"
                if($attempt -lt $StartupAttempts -and $RetryDelaySeconds -gt 0){
                    $delayMilliseconds=$RetryDelaySeconds*1000
                    & $sleep $delayMilliseconds
                }
            }
        }
        $message="Unattended startup failed after $StartupAttempts attempt(s): $lastError"
        & $log $message
        [Console]::Error.WriteLine($message)
        throw $message
    }finally{
        & $exitLock $lock
    }
}

function Invoke-UnattendedStartupMain {
    param(
        [switch]$Install,
        [switch]$Uninstall,
        [switch]$Status,
        [switch]$Run,
        [switch]$IncludeKomgaRelay,
        [int]$WaitForVolumeSeconds=180,
        [int]$StartupAttempts=2,
        [int]$RetryDelaySeconds=20,
        [string]$TaskName='MediaManager.UnattendedStartup'
    )
    $repositoryRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    $actionCount=0
    foreach($flag in @($Install,$Uninstall,$Status,$Run)){
        if([bool]$flag){$actionCount++}
    }
    if($actionCount -gt 1){throw 'Choose only one of -Install, -Uninstall, -Status or -Run.'}
    if($actionCount -eq 0){$Status=$true}
    if($Status){
        $info=Get-UnattendedStartupStatus -RepositoryRoot $repositoryRoot -TaskName $TaskName
        if(-not $info.Exists){
            Write-Output ("Unattended startup task '"+$TaskName+"' is not registered (opt-in remains off).")
            return
        }
        Write-Output ("Unattended startup task '"+$TaskName+"' is registered: "+$info.State)
        Write-Output ("  Owned: "+$info.Owned)
        Write-Output ("  Execute: "+$info.Execute)
        Write-Output ("  Arguments: "+$info.Arguments)
        Write-Output ("  WorkingDirectory: "+$info.WorkingDirectory)
        Write-Output ("  UserId: "+$info.UserId)
        return
    }
    if($Install){
        $result=Register-UnattendedStartupTask -RepositoryRoot $repositoryRoot -TaskName $TaskName -IncludeKomgaRelay:$IncludeKomgaRelay -WaitForVolumeSeconds $WaitForVolumeSeconds -StartupAttempts $StartupAttempts -RetryDelaySeconds $RetryDelaySeconds
        Write-Output ("Unattended startup task '"+$result.TaskName+"': "+$result.Status)
        return
    }
    if($Uninstall){
        $result=Unregister-UnattendedStartupTask -RepositoryRoot $repositoryRoot -TaskName $TaskName
        Write-Output ("Unattended startup task '"+$TaskName+"': "+$result.Status)
        return
    }
    if($Run){
        Set-Location $repositoryRoot
        $result=Invoke-UnattendedStartup -RepositoryRoot $repositoryRoot -WaitForVolumeSeconds $WaitForVolumeSeconds -StartupAttempts $StartupAttempts -RetryDelaySeconds $RetryDelaySeconds -IncludeKomgaRelay:$IncludeKomgaRelay
        Write-Output ("Unattended startup "+$result.Status+" on attempt "+$result.Attempts+"; Komga LAN relay included: "+$result.IncludeKomgaRelay)
        return
    }
}

if($MyInvocation.InvocationName -ne '.'){
    Invoke-UnattendedStartupMain -Install:$Install -Uninstall:$Uninstall -Status:$Status -Run:$Run -IncludeKomgaRelay:$IncludeKomgaRelay -WaitForVolumeSeconds $WaitForVolumeSeconds -StartupAttempts $StartupAttempts -RetryDelaySeconds $RetryDelaySeconds -TaskName $TaskName
}

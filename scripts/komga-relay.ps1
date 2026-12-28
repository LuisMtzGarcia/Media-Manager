# Optional, explicit managed Komga LAN relay.
# Dot-sourcing defines functions only. Default invocation starts or adopts the fixed relay;
# -Stop stops only the verified managed relay. No firewall or router settings are changed.
[CmdletBinding()]
param([switch]$Stop)
$ErrorActionPreference='Stop'
if(-not (Get-Command Get-RecoveryField -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\service-recovery.ps1"
}
if(-not (Get-Command Test-KomgaRelayProcess -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\device-setup.ps1"
}

function Get-KomgaRelayConfiguration {
    param([Parameter(Mandatory=$true)][string]$RepositoryRoot)
    $root=(Get-RecoveryCanonicalPathOrFull $RepositoryRoot).TrimEnd([char[]]@('\','/'))
    $runtime=Join-Path $root '.runtime'
    return [pscustomobject]@{
        RepositoryRoot=$root
        NodePath=(Get-RecoveryCanonicalPathOrFull (Join-Path $root '.tools\node-v24.24.0-win-x64\node.exe'))
        ScriptPath=(Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root 'scripts') 'komga-relay.mjs'))
        RuntimeDirectory=$runtime
        PidFile=Join-Path $runtime 'komga-relay.pid'
        OutputLog=Join-Path $runtime 'komga-relay.log'
        ErrorLog=Join-Path $runtime 'komga-relay-error.log'
        BindAddress='192.168.1.108'
        Port=25601
        TargetAddress='127.0.0.1'
        TargetPort=25601
    }
}

function New-KomgaRelayListenerAdapters {
    param([Parameter(Mandatory=$true)][scriptblock]$GetAllListeners)
    $getField=${function:Get-RecoveryField}
    $listenerAdapter={
        param($Port)
        $all=@(& $GetAllListeners $Port | Where-Object { $null -ne $_ })
        $forwarded=@()
        foreach($listener in $all){
            $address=[string](& $getField $listener 'LocalAddress')
            if($address -eq '127.0.0.1' -or $address -eq '::1'){continue}
            $forwarded+=$listener
        }
        return $forwarded
    }.GetNewClosure()
    return @{ GetListeners=$listenerAdapter }
}

function New-KomgaRelayProcessMatcher {
    param([Parameter(Mandatory=$true)][string]$NodePath)
    $testRelayProcess=${function:Test-KomgaRelayProcess}
    return ({ param($Process) & $testRelayProcess -Process $Process -ExpectedNodePath $NodePath }).GetNewClosure()
}

function Start-KomgaRelay {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{}
    )
    Assert-RecoveryRehearsalUnsupported -Script 'komga-relay.ps1' -Reason 'it uses live port 25601; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
    $config=Get-KomgaRelayConfiguration -RepositoryRoot $RepositoryRoot
    $exists=Get-RecoveryAdapter $Adapters 'Exists' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $resolve=Get-RecoveryAdapter $Adapters 'ResolvePath' { param($path) (Resolve-Path -LiteralPath $path -ErrorAction Stop).Path }
    if(-not (& $exists $config.NodePath)){
        throw 'Bundled Node.js was not found at .tools\node-v24.24.0-win-x64\node.exe. Run scripts\bootstrap.ps1 first; no system Node fallback is used.'
    }
    if(-not (& $exists $config.ScriptPath)){
        throw 'Relay script scripts\komga-relay.mjs was not found.'
    }
    $node=(& $resolve $config.NodePath)
    $scriptPath=(& $resolve $config.ScriptPath)
    $volumeCheck=Get-RecoveryAdapter $Adapters 'VerifyVolume' ({
        param($root)
        & (Join-Path (Join-Path $root 'scripts') 'volume.ps1') | Out-Null
    }).GetNewClosure()
    & $volumeCheck $config.RepositoryRoot
    $testHttpStatus=${function:Test-RecoveryHttpStatus}
    $targetProbe=Get-RecoveryAdapter $Adapters 'TestTarget' ({
        param()
        return (& $testHttpStatus -Url 'http://127.0.0.1:25601/api/v1/claim' -AllowedStatusCodes @(200) -TimeoutSeconds 2)
    }).GetNewClosure()
    $targetReady=$false
    try{$targetReady=& $targetProbe}catch{$targetReady=$false}
    if(-not $targetReady){
        throw 'Komga loopback target http://127.0.0.1:25601/api/v1/claim is not ready; start scripts/start.ps1 or scripts/komga.ps1 first'
    }
    $ensureRuntime=Get-RecoveryAdapter $Adapters 'EnsureRuntime' ({
        param($directory)
        if(!(Test-Path -LiteralPath $directory -PathType Container)){
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
        }
    }).GetNewClosure()
    & $ensureRuntime $config.RuntimeDirectory
    $getAllListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $listenerAdapters=New-KomgaRelayListenerAdapters -GetAllListeners $getAllListeners
    $startAdapters=@{}
    foreach($key in $Adapters.Keys){$startAdapters[$key]=$Adapters[$key]}
    $startAdapters['GetListeners']=$listenerAdapters['GetListeners']
    $nodePath=$node
    $relayScript=$scriptPath
    $workingDirectory=$config.RepositoryRoot
    $outputLog=$config.OutputLog
    $errorLog=$config.ErrorLog
    $start={
        Start-RecoveryDetachedProcess -FilePath $nodePath -Arguments ('"'+$relayScript+'"') -WorkingDirectory $workingDirectory -StandardOutputPath $outputLog -StandardErrorPath $errorLog
    }.GetNewClosure()
    $matcher=New-KomgaRelayProcessMatcher -NodePath $node
    return Start-RecoveryService -Name 'komga-relay' -Port $config.Port -ExpectedPath $node -RequiredTokens @('komga-relay.mjs') -PidFile $config.PidFile -Start $start -StartupAttempts 15 -StartupDelayMilliseconds 400 -Adapters $startAdapters -AllowedListenerAddresses @($config.BindAddress) -ProcessMatcher $matcher
}

function Stop-KomgaRelay {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [hashtable]$Adapters=@{}
    )
    Assert-RecoveryRehearsalUnsupported -Script 'komga-relay.ps1' -Reason 'it uses live port 25601; use scripts/service-supervisor.ps1 -Run -DeploymentRoot <rehearsal root> instead'
    $config=Get-KomgaRelayConfiguration -RepositoryRoot $RepositoryRoot
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
    $resolve=Get-RecoveryAdapter $Adapters 'ResolvePath' { param($path) (Resolve-Path -LiteralPath $path -ErrorAction Stop).Path }
    $resolvedNode=$config.NodePath
    try{$resolvedNode=& $resolve $config.NodePath}catch{$resolvedNode=$config.NodePath}
    $matcher=New-KomgaRelayProcessMatcher -NodePath $resolvedNode
    $candidateId=$null
    $pidInfo=Read-RecoveryPidFile -Path $config.PidFile
    if($pidInfo.Valid){
        $tracked=& $getProcess $pidInfo.Value
        if($null -ne $tracked -and (Test-KomgaRelayProcess -Process $tracked -ExpectedNodePath $resolvedNode)){
            $candidateId=$pidInfo.Value
        }
    }
    if($null -eq $candidateId){
        $listeners=@(& $getListeners $config.Port | Where-Object { $null -ne $_ })
        $owners=@()
        foreach($listener in $listeners){
            if([string](Get-RecoveryField $listener 'LocalAddress') -eq $config.BindAddress){
                $owners+=[int](Get-RecoveryField $listener 'OwningProcess')
            }
        }
        $uniqueOwners=@($owners | Sort-Object -Unique)
        if($uniqueOwners.Count -gt 1){
            throw 'Komga LAN relay has multiple listener owners; preserving existing processes'
        }
        if($uniqueOwners.Count -eq 1){
            $ownerId=[int]$uniqueOwners[0]
            $owner=& $getProcess $ownerId
            if($null -eq $owner -or -not (Test-KomgaRelayProcess -Process $owner -ExpectedNodePath $resolvedNode)){
                throw 'Komga LAN relay listener is owned by another process; preserving existing listener'
            }
            $candidateId=$ownerId
        }
    }
    if($null -eq $candidateId){
        return [pscustomobject]@{ Status='NotRunning'; Stopped=$false; ProcessId=$null }
    }
    $stopAdapters=@{}
    foreach($key in $Adapters.Keys){$stopAdapters[$key]=$Adapters[$key]}
    $stop=Stop-RecoveryService -ProcessId $candidateId -PidFile $config.PidFile -ExpectedPath $resolvedNode -RequiredTokens @('komga-relay.mjs') -Adapters $stopAdapters -Matcher $matcher
    if(!$stop.Gone -or $stop.Preserved){
        throw "Komga LAN relay process $candidateId could not be stopped safely; preserving existing process"
    }
    return [pscustomobject]@{ Status='Stopped'; Stopped=$true; ProcessId=$candidateId }
}

if($MyInvocation.InvocationName -ne '.'){
    Set-Location "$PSScriptRoot\.."
    $repositoryRoot=(Resolve-Path (Join-Path $PSScriptRoot '..')).Path
    if($Stop){
        $stopped=Stop-KomgaRelay -RepositoryRoot $repositoryRoot
        if($stopped.Stopped){
            Write-Output ("Stopped Komga LAN relay (PID "+$stopped.ProcessId+")")
        }else{
            Write-Output 'Komga LAN relay is not running.'
        }
    }else{
        $started=Start-KomgaRelay -RepositoryRoot $repositoryRoot
        Write-Output ("Komga LAN relay "+$started.Status+" on http://192.168.1.108:25601 (PID "+$started.ProcessId+")")
    }
}

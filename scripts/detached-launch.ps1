# Durable detached process launcher for persistent local services.
# Dot-sourcing defines functions only. Persistent processes are created through
# the Windows WMI/CIM Win32_Process broker so they are not attached to the
# caller's console, shell or job object. A short-lived WMI-launched broker sets
# up working directory, explicit environment and log redirection, writes the
# child PID handshake and exits; the service child keeps running detached.
[CmdletBinding()]
param([string]$Broker=$null)
$ErrorActionPreference='Stop'
$script:DetachedLaunchBrokerPath=Join-Path $PSScriptRoot 'detached-launch.ps1'

function ConvertTo-DetachedWindowsArgument {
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

function Start-RecoveryBrokerProcess {
    param(
        [Parameter(Mandatory=$true)][string]$CommandLine,
        [Parameter(Mandatory=$true)][string]$WorkingDirectory,
        [hashtable]$Environment=@{}
    )
    $variables=@{}
    $current=[Environment]::GetEnvironmentVariables()
    foreach($key in $current.Keys){
        $variables[[string]$key]=[string]$current[$key]
    }
    foreach($key in $Environment.Keys){
        $name=[string]$key
        $value=$Environment[$key]
        if($null -eq $value){
            foreach($existing in @($variables.Keys)){
                if([string]::Equals([string]$existing,$name,[StringComparison]::OrdinalIgnoreCase)){$variables.Remove($existing)}
            }
        }else{
            $variables[$name]=[string]$value
        }
    }
    $environmentList=@()
    foreach($key in @($variables.Keys | Sort-Object)){
        $environmentList+=([string]$key+'='+[string]$variables[$key])
    }
    $startupProperties=@{ ShowWindow=[uint16]0 }
    if($environmentList.Count -gt 0){$startupProperties['EnvironmentVariables']=[string[]]$environmentList}
    $startup=New-CimInstance -ClassName Win32_ProcessStartup -Property $startupProperties -ClientOnly
    $result=Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine=$CommandLine
        CurrentDirectory=$WorkingDirectory
        ProcessStartupInformation=$startup
    } -ErrorAction Stop
    if($null -eq $result -or [int]$result.ReturnValue -ne 0 -or [int]$result.ProcessId -lt 1){
        $code=if($null -eq $result){'unknown'}else{[int]$result.ReturnValue}
        throw "Detached broker launch failed (Win32_Process.Create returned $code)"
    }
    return [int]$result.ProcessId
}

function Start-RecoveryDetachedProcess {
    param(
        [Parameter(Mandatory=$true)][string]$FilePath,
        [AllowNull()][AllowEmptyString()][string]$Arguments='',
        [Parameter(Mandatory=$true)][string]$WorkingDirectory,
        [hashtable]$Environment=@{},
        [AllowNull()][AllowEmptyString()][string]$StandardOutputPath=$null,
        [AllowNull()][AllowEmptyString()][string]$StandardErrorPath=$null,
        [switch]$Hidden,
        [int]$HandshakeTimeoutMilliseconds=10000
    )
    if([string]::IsNullOrWhiteSpace($FilePath)){throw 'FilePath is required'}
    if([string]::IsNullOrWhiteSpace($WorkingDirectory)){throw 'WorkingDirectory is required'}
    if(-not (Test-Path -LiteralPath $WorkingDirectory -PathType Container)){throw "WorkingDirectory missing: $WorkingDirectory"}
    if(-not (Test-Path -LiteralPath $FilePath -PathType Leaf)){throw "Executable missing: $FilePath"}
    $workingDirectory=[IO.Path]::GetFullPath($WorkingDirectory)
    $executable=[IO.Path]::GetFullPath($FilePath)
    $tempBase=Join-Path ([IO.Path]::GetTempPath()) ('mm-detached-'+[guid]::NewGuid().ToString('N'))
    $configPath=$tempBase+'.json'
    $handshakePath=$tempBase+'.result.json'
    $config=[pscustomobject]@{
        FilePath=$executable
        Arguments=[string]$Arguments
        WorkingDirectory=$workingDirectory
        OutputPath=[string]$StandardOutputPath
        ErrorPath=[string]$StandardErrorPath
    }
    [IO.File]::WriteAllText($configPath,(ConvertTo-Json -InputObject $config -Compress -Depth 4),(New-Object System.Text.UTF8Encoding -ArgumentList @($false)))
    try{
        $windowsPowerShell=Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
        if(-not (Test-Path -LiteralPath $windowsPowerShell -PathType Leaf)){$windowsPowerShell='powershell.exe'}
        $brokerCommand=(ConvertTo-DetachedWindowsArgument $windowsPowerShell)+' -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File '+(ConvertTo-DetachedWindowsArgument $script:DetachedLaunchBrokerPath)+' -Broker '+(ConvertTo-DetachedWindowsArgument $configPath)
        $brokerId=Start-RecoveryBrokerProcess -CommandLine $brokerCommand -WorkingDirectory $workingDirectory -Environment $Environment
        $brokerStart=$null
        try{
            $brokerItem=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$brokerId) -ErrorAction Stop
            if($null -ne $brokerItem -and $brokerItem.CreationDate -is [DateTime]){$brokerStart=$brokerItem.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}
        }catch{}
        $sleepMilliseconds=50
        $waited=0
        while($waited -lt $HandshakeTimeoutMilliseconds -and -not (Test-Path -LiteralPath $handshakePath -PathType Leaf)){
            Start-Sleep -Milliseconds $sleepMilliseconds
            $waited+=$sleepMilliseconds
        }
        if(-not (Test-Path -LiteralPath $handshakePath -PathType Leaf)){
            try{
                $current=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$brokerId) -ErrorAction SilentlyContinue
                if($null -ne $current -and $current.CreationDate -is [DateTime] -and -not [string]::IsNullOrWhiteSpace($brokerStart)){
                    $actual=$current.CreationDate.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)
                    if($actual -ceq $brokerStart -and ([string]$current.CommandLine).IndexOf($configPath,[StringComparison]::OrdinalIgnoreCase) -ge 0){
                        Stop-Process -Id ([int]$brokerId) -Force -ErrorAction SilentlyContinue
                    }
                }
            }catch{}
            throw "Detached process handshake timed out after $HandshakeTimeoutMilliseconds ms"
        }
        $raw=[IO.File]::ReadAllText($handshakePath)
        $handshake=$null
        try{$handshake=ConvertFrom-Json -InputObject $raw -ErrorAction Stop}catch{throw 'Detached process handshake was unreadable'}
        if($null -eq $handshake){throw 'Detached process handshake was empty'}
        if(-not [string]::IsNullOrWhiteSpace([string]$handshake.Error)){throw ("Detached process launch failed: "+[string]$handshake.Error)}
        $processId=[int]$handshake.ProcessId
        if($processId -lt 1){throw 'Detached process handshake returned an invalid PID'}
        return [pscustomobject]@{
            Id=$processId
            ProcessId=$processId
            BrokerProcessId=$brokerId
            Detached=$true
            FilePath=$executable
            WorkingDirectory=$workingDirectory
        }
    }finally{
        try{if(Test-Path -LiteralPath $configPath -PathType Leaf){Remove-Item -LiteralPath $configPath -Force -ErrorAction SilentlyContinue}}catch{}
        try{if(Test-Path -LiteralPath $handshakePath -PathType Leaf){Remove-Item -LiteralPath $handshakePath -Force -ErrorAction SilentlyContinue}}catch{}
    }
}

function Invoke-RecoveryDetachedBroker {
    param([Parameter(Mandatory=$true)][string]$ConfigPath)
    $handshakePath=$ConfigPath -replace '\.json$','.result.json'
    $writeHandshake={
        param($processId,$message)
        $payload=[pscustomobject]@{ ProcessId=if($null -eq $processId){$null}else{[int]$processId}; Error=if([string]::IsNullOrWhiteSpace([string]$message)){$null}else{[string]$message} }
        [IO.File]::WriteAllText($handshakePath,(ConvertTo-Json -InputObject $payload -Compress -Depth 4),(New-Object System.Text.UTF8Encoding -ArgumentList @($false)))
    }
    try{
        if(-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)){throw 'Detached launch configuration missing'}
        $config=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($ConfigPath)) -ErrorAction Stop
        if($null -eq $config){throw 'Detached launch configuration invalid'}
        $startParameters=@{
            FilePath=[string]$config.FilePath
            WorkingDirectory=[string]$config.WorkingDirectory
            WindowStyle='Hidden'
            PassThru=$true
        }
        if(-not [string]::IsNullOrWhiteSpace([string]$config.Arguments)){$startParameters['ArgumentList']=[string]$config.Arguments}
        if(-not [string]::IsNullOrWhiteSpace([string]$config.OutputPath)){$startParameters['RedirectStandardOutput']=[string]$config.OutputPath}
        if(-not [string]::IsNullOrWhiteSpace([string]$config.ErrorPath)){$startParameters['RedirectStandardError']=[string]$config.ErrorPath}
        $process=Start-Process @startParameters
        if($null -eq $process -or [int]$process.Id -lt 1){throw 'Child process did not return a PID'}
        & $writeHandshake ([int]$process.Id) $null
    }catch{
        try{& $writeHandshake $null ([string]$_.Exception.Message)}catch{}
        exit 1
    }
}

if($MyInvocation.InvocationName -ne '.' -and -not [string]::IsNullOrWhiteSpace($Broker)){
    Invoke-RecoveryDetachedBroker -ConfigPath $Broker
}

# Device Setup launcher and shared Komga relay coexistence helpers.
# Running this script directly shows read-only bounded status and explicit actions.
# Dot-sourcing defines functions only; it does not probe, open or change anything.

if(-not (Get-Command Test-RecoveryHttpStatus -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\service-recovery.ps1"
}

function Test-KomgaRelayProcess {
    param(
        $Process,
        [Parameter(Mandatory=$true)][string]$ExpectedNodePath
    )
    if($null -eq $Process){return $false}
    if(-not (Test-RecoveryProcessIdentity -Process $Process -ExpectedPath $ExpectedNodePath -RequiredTokens @('komga-relay.mjs'))){return $false}
    $commandLine=[string](Get-RecoveryField $Process 'CommandLine')
    if($commandLine -notmatch '(?i)^\s*(?:"[^"]*node\.exe"|\S*node\.exe)\s+(?:"(?:[^"]*[\\/])?scripts[\\/]komga-relay\.mjs"|(?:[^\s"]*[\\/])?scripts[\\/]komga-relay\.mjs)\s*$'){return $false}
    return $true
}

function Test-KomgaRelayListener {
    param(
        $Listener,
        $Process,
        [Parameter(Mandatory=$true)][string]$ExpectedNodePath
    )
    if($null -eq $Listener){return $false}
    $address=[string](Get-RecoveryField $Listener 'LocalAddress')
    if($address -ne '192.168.1.108'){return $false}
    $port=Get-RecoveryField $Listener 'LocalPort'
    $owner=Get-RecoveryField $Listener 'OwningProcess'
    if($null -eq $port -or $null -eq $owner){return $false}
    $portValue=0
    $ownerValue=0
    if(-not [int]::TryParse([string]$port,[ref]$portValue) -or $portValue -ne 25601){return $false}
    if(-not [int]::TryParse([string]$owner,[ref]$ownerValue) -or $ownerValue -lt 1){return $false}
    return (Test-KomgaRelayProcess -Process $Process -ExpectedNodePath $ExpectedNodePath)
}

function Get-KomgaCompatibleListeners {
    param(
        $Listeners,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess,
        [Parameter(Mandatory=$true)][string]$ExpectedNodePath
    )
    $all=@($Listeners | Where-Object { $null -ne $_ })
    $loopback=@()
    $relayListeners=@()
    foreach($listener in $all){
        $address=[string](Get-RecoveryField $listener 'LocalAddress')
        if(@('127.0.0.1','::1') -contains $address){
            $loopback+=$listener
            continue
        }
        $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
        $owner=$null
        if($null -ne $ownerRaw){
            $ownerId=0
            if([int]::TryParse([string]$ownerRaw,[ref]$ownerId) -and $ownerId -gt 0){
                try{$owner=& $GetProcess $ownerId}catch{$owner=$null}
            }
        }
        if(Test-KomgaRelayListener -Listener $listener -Process $owner -ExpectedNodePath $ExpectedNodePath){
            $relayListeners+=$listener
        }else{
            $loopback+=$listener
        }
    }
    if($relayListeners.Count -gt 1){
        return $all
    }
    return $loopback
}

function New-KomgaListenerAdapters {
    param(
        [Parameter(Mandatory=$true)][scriptblock]$GetAllListeners,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess,
        [Parameter(Mandatory=$true)][string]$ExpectedNodePath
    )
    $listenersAdapter={
        param($Port)
        $all=@(& $GetAllListeners $Port | Where-Object { $null -ne $_ })
        return @(Get-KomgaCompatibleListeners -Listeners $all -GetProcess $GetProcess -ExpectedNodePath $ExpectedNodePath)
    }.GetNewClosure()
    return @{ GetListeners=$listenersAdapter }
}

function Test-DeviceSetupPrivateIPv4 {
    param([AllowNull()][AllowEmptyString()][string]$Address)
    if([string]::IsNullOrWhiteSpace($Address)){return $false}
    $parts=$Address.Trim().Split('.')
    if($parts.Length -ne 4){return $false}
    $octets=@()
    foreach($part in $parts){
        if($part -notmatch '^(0|[1-9][0-9]{0,2})$'){return $false}
        $value=[int]$part
        if($value -gt 255){return $false}
        $octets+=$value
    }
    if($octets[0] -eq 10){return $true}
    if($octets[0] -eq 172 -and $octets[1] -ge 16 -and $octets[1] -le 31){return $true}
    if($octets[0] -eq 192 -and $octets[1] -eq 168){return $true}
    return $false
}

function Get-DeviceSetupPrivateLanAddresses {
    $addresses=@()
    try{$items=@(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction Stop)}catch{return @()}
    foreach($item in $items){
        $address=[string](Get-RecoveryField $item 'IPAddress')
        if((Test-DeviceSetupPrivateIPv4 -Address $address) -and ($addresses -notcontains $address)){
            $addresses+=$address
        }
    }
    return @($addresses)
}

function Test-DeviceSetupHttpReachable {
    param(
        [Parameter(Mandatory=$true)][string]$Url,
        [int]$TimeoutSeconds=2
    )
    if($TimeoutSeconds -lt 1 -or $TimeoutSeconds -gt 10){return $false}
    return (Test-RecoveryHttpStatus -Url $Url -AllowedStatusCodes @(200) -TimeoutSeconds $TimeoutSeconds)
}

function Get-DeviceSetupConfiguration {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [ValidateRange(1,10)][int]$ProbeTimeoutSeconds=2
    )
    return [pscustomobject]@{
        RepositoryRoot=$RepositoryRoot
        ProbeTimeoutSeconds=$ProbeTimeoutSeconds
        JellyfinUrl='http://127.0.0.1:18096/'
        JellyfinHealthUrl='http://127.0.0.1:18096/health'
        KomgaUrl='http://127.0.0.1:25601/'
        KomgaHealthUrl='http://127.0.0.1:25601/api/v1/claim'
        KomgaRelayUrl='http://192.168.1.108:25601/'
        KomgaRelayHealthUrl='http://192.168.1.108:25601/api/v1/claim'
        TelegramLauncher=(Join-Path $RepositoryRoot 'Telegram.cmd')
        KomgaRelayLauncher=(Join-Path $RepositoryRoot 'Komga LAN Relay.cmd')
    }
}

function Format-DeviceSetupAvailability {
    param([bool]$Available)
    if($Available){return 'Available'}
    return 'Not reachable'
}

function Write-DeviceSetupMessage {
    param([AllowEmptyString()][string]$Message='')
    Write-Host $Message
}

function Read-DeviceSetupInput {
    param([Parameter(Mandatory=$true)][string]$Prompt)
    Write-Host -NoNewline ($Prompt+': ')
    $line=[Console]::ReadLine()
    if($null -eq $line){Write-Host ''}
    return $line
}

function Show-DeviceSetup {
    param([Parameter(Mandatory=$true)]$Configuration)
    $jellyfinAvailable=Test-DeviceSetupHttpReachable -Url $Configuration.JellyfinHealthUrl -TimeoutSeconds $Configuration.ProbeTimeoutSeconds
    $komgaAvailable=Test-DeviceSetupHttpReachable -Url $Configuration.KomgaHealthUrl -TimeoutSeconds $Configuration.ProbeTimeoutSeconds
    $relayAvailable=Test-DeviceSetupHttpReachable -Url $Configuration.KomgaRelayHealthUrl -TimeoutSeconds $Configuration.ProbeTimeoutSeconds
    $addresses=@(Get-DeviceSetupPrivateLanAddresses)
    $checkedAt=(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Write-DeviceSetupMessage 'Media Manager - Device Setup'
    Write-DeviceSetupMessage ('Status checked {0} | bounded local HTTP probes ({1}s timeout each). Nothing was started or opened.' -f $checkedAt,$Configuration.ProbeTimeoutSeconds)
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'Service availability (probed from this PC only; does not prove device/LAN reachability or firewall rules):'
    Write-DeviceSetupMessage ('  Jellyfin         {0}  [{1}]' -f $Configuration.JellyfinUrl,(Format-DeviceSetupAvailability $jellyfinAvailable))
    Write-DeviceSetupMessage ('  Komga            {0}  [{1}]' -f $Configuration.KomgaUrl,(Format-DeviceSetupAvailability $komgaAvailable))
    Write-DeviceSetupMessage ('  Komga LAN relay  {0}  [{1}]' -f $Configuration.KomgaRelayUrl,(Format-DeviceSetupAvailability $relayAvailable))
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'App URLs:'
    Write-DeviceSetupMessage ('  Jellyfin web UI on this PC: {0}' -f $Configuration.JellyfinUrl)
    Write-DeviceSetupMessage ('  Komga on this PC: {0}' -f $Configuration.KomgaUrl)
    Write-DeviceSetupMessage ('  Komga optional fixed LAN relay: {0} (only while the relay window is open; PC must own 192.168.1.108 and iPad must be on 192.168.1.0/24)' -f $Configuration.KomgaRelayUrl)
    if($addresses.Count -gt 0){
        foreach($address in $addresses){
            Write-DeviceSetupMessage ('  Detected private LAN IPv4 on this PC: {0}' -f $address)
            Write-DeviceSetupMessage ('  Jellyfin for Apple TV/Infuse: http://{0}:18096/ (only with owner-approved private LAN binding and firewall)' -f $address)
            Write-DeviceSetupMessage ('  Komga for iPad/Tachimanga: http://{0}:25601/ (only with owner-approved private LAN binding and firewall; fixed relay is 192.168.1.108:25601)' -f $address)
        }
    }else{
        Write-DeviceSetupMessage '  Detected private LAN IPv4 on this PC: none detected (run ipconfig and replace <PC-LAN-IP>)'
        Write-DeviceSetupMessage '  Jellyfin for Apple TV/Infuse: http://<PC-LAN-IP>:18096/ (only with owner-approved private LAN binding and firewall)'
        Write-DeviceSetupMessage '  Komga for iPad/Tachimanga: http://<PC-LAN-IP>:25601/ (only with owner-approved private LAN binding and firewall; fixed relay is 192.168.1.108:25601)'
    }
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'Telegram pairing (choose [1] to open Telegram.cmd):'
    Write-DeviceSetupMessage '  1. Create a new dedicated bot with @BotFather; never reuse an existing bot or one with an active webhook.'
    Write-DeviceSetupMessage '  2. Paste the bot token only at the Telegram.cmd masked prompt. This screen never reads or prints tokens, passwords or pairing codes.'
    Write-DeviceSetupMessage '  3. In the private chat with that bot tap Start and send the exact /pair <code> line shown by Telegram.cmd within five minutes.'
    Write-DeviceSetupMessage '  4. Keep the Telegram window open and send /help to check. BOT_ACTIVE means another listener window is already open.'
    Write-DeviceSetupMessage '  5. If pairing expires, reopen Telegram.cmd for a fresh code. No inbound port or router forwarding is needed.'
    Write-DeviceSetupMessage 'Device sign-in (dedicated non-admin viewer accounts only; never use admin/manager credentials on devices):'
    Write-DeviceSetupMessage '  Apple TV (Infuse): Settings > Shares > Jellyfin, then http://<PC-LAN-IP>:18096/'
    Write-DeviceSetupMessage '  iPad Mini (Tachimanga): add Komga at http://192.168.1.108:25601/ (fixed relay) or the owner-approved private LAN URL.'
    Write-DeviceSetupMessage '  Keep .env and .runtime/telegram.env private; this launcher does not read or display their contents.'
    Write-DeviceSetupMessage 'If a service is not reachable, start the PC services first with Media Manager.cmd or scripts/start.ps1. Device Setup changes no service, firewall or router settings.'
}

function Test-DeviceSetupFile {
    param([Parameter(Mandatory=$true)][string]$Path)
    return (Test-Path -LiteralPath $Path -PathType Leaf)
}

function Start-DeviceSetupProcess {
    param(
        [Parameter(Mandatory=$true)][string]$Target,
        [AllowNull()][AllowEmptyString()][string]$WorkingDirectory=$null
    )
    if([string]::IsNullOrWhiteSpace($WorkingDirectory)){
        Start-Process -FilePath $Target | Out-Null
    }else{
        Start-Process -FilePath $Target -WorkingDirectory $WorkingDirectory | Out-Null
    }
}

function Open-DeviceSetupLauncher {
    param(
        [Parameter(Mandatory=$true)][string]$Path,
        [Parameter(Mandatory=$true)][string]$WorkingDirectory
    )
    if(-not (Test-DeviceSetupFile -Path $Path)){
        throw "Launcher not found: $Path"
    }
    Start-DeviceSetupProcess -Target $Path -WorkingDirectory $WorkingDirectory
}

function Start-DeviceSetupWebUi {
    param([Parameter(Mandatory=$true)][string]$Url)
    Start-DeviceSetupProcess -Target $Url
}

function Invoke-DeviceSetup {
    param(
        [string]$RepositoryRoot=$null,
        [ValidateRange(1,10)][int]$ProbeTimeoutSeconds=2
    )
    if([string]::IsNullOrWhiteSpace($RepositoryRoot)){
        $RepositoryRoot=Split-Path -Parent $PSScriptRoot
    }
    $configuration=Get-DeviceSetupConfiguration -RepositoryRoot $RepositoryRoot -ProbeTimeoutSeconds $ProbeTimeoutSeconds
    while($true){
        Show-DeviceSetup -Configuration $configuration
        Write-DeviceSetupMessage ''
        Write-DeviceSetupMessage 'Actions (nothing opens until you choose):'
        Write-DeviceSetupMessage '  [1] Open Telegram.cmd'
        Write-DeviceSetupMessage '  [2] Open Komga LAN Relay.cmd (optional fixed 192.168.1.108:25601 relay)'
        Write-DeviceSetupMessage ('  [3] Open Jellyfin web UI ({0})' -f $configuration.JellyfinUrl)
        Write-DeviceSetupMessage '  [R] Refresh status (or press Enter)'
        Write-DeviceSetupMessage '  [Q] Quit'
        $choice=Read-DeviceSetupInput -Prompt 'Choose an action'
        if($null -eq $choice){
            Write-DeviceSetupMessage 'Input closed; exiting without opening anything.'
            return
        }
        $normalized=([string]$choice).Trim()
        if($normalized -eq '' -or $normalized -match '^[Rr]$'){continue}
        if($normalized -match '^[Qq]$'){
            Write-DeviceSetupMessage 'Device Setup closed.'
            return
        }
        try{
            if($normalized -eq '1'){
                Open-DeviceSetupLauncher -Path $configuration.TelegramLauncher -WorkingDirectory $configuration.RepositoryRoot
                Write-DeviceSetupMessage 'Requested Telegram.cmd in a separate window. Use only that launcher for the token prompt and pairing code.'
            }elseif($normalized -eq '2'){
                Open-DeviceSetupLauncher -Path $configuration.KomgaRelayLauncher -WorkingDirectory $configuration.RepositoryRoot
                Write-DeviceSetupMessage 'Requested Komga LAN Relay.cmd in a separate window. Keep it open only while LAN Komga access is wanted.'
            }elseif($normalized -eq '3'){
                Start-DeviceSetupWebUi -Url $configuration.JellyfinUrl
                Write-DeviceSetupMessage ('Requested the Jellyfin web UI {0} in the default browser.' -f $configuration.JellyfinUrl)
            }else{
                Write-DeviceSetupMessage ('Unknown choice: {0}. Enter 1, 2, 3, R or Q.' -f $normalized)
            }
        }catch{
            Write-DeviceSetupMessage ('Action failed: {0}' -f $_.Exception.Message)
        }
    }
}

if($MyInvocation.InvocationName -ne '.'){
    Invoke-DeviceSetup
}

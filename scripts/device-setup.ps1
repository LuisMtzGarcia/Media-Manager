# Device Setup launcher and shared Komga relay coexistence helpers.
# Running this script directly shows read-only bounded status and explicit actions.
# Dot-sourcing defines functions only; it does not probe, open or change anything.

[CmdletBinding()]
param()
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
    $getCompatibleListeners=${function:Get-KomgaCompatibleListeners}
    $listenersAdapter={
        param($Port)
        $all=@(& $GetAllListeners $Port | Where-Object { $null -ne $_ })
        return @(& $getCompatibleListeners -Listeners $all -GetProcess $GetProcess -ExpectedNodePath $ExpectedNodePath)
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

function Get-DeviceSetupListenerSnapshot {
    param([Parameter(Mandatory=$true)][int]$Port)
    try{
        $items=@(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
        return [pscustomobject]@{ Inspected=$true; Listeners=@($items) }
    }catch{
        return [pscustomobject]@{ Inspected=$false; Listeners=@() }
    }
}

function Get-DeviceSetupProcessInfo {
    param([Parameter(Mandatory=$true)][int]$ProcessId)
    return (Get-RecoveryNativeProcessInfo -ProcessId $ProcessId)
}

function Get-DeviceSetupListenerReadiness {
    param(
        $Listeners,
        [bool]$Inspected=$true,
        [Parameter(Mandatory=$true)][int]$Port,
        [scriptblock]$GetProcess=$null,
        [AllowNull()][AllowEmptyString()][string]$ExpectedRelayNodePath=$null
    )
    $loopback=@()
    $privateLan=@()
    $verifiedRelay=@()
    $otherLan=@()
    $wildcard=@()
    $other=@()
    foreach($listener in @($Listeners | Where-Object { $null -ne $_ })){
        $address=[string](Get-RecoveryField $listener 'LocalAddress')
        $label=$address+':'+[string]$Port
        if(@('127.0.0.1','::1') -contains $address){
            $loopback+=$label
            continue
        }
        if(@('0.0.0.0','::') -contains $address){
            $wildcard+=$label
            continue
        }
        if(Test-DeviceSetupPrivateIPv4 -Address $address){
            if($Port -eq 25601){
                $isRelay=$false
                if($null -ne $GetProcess -and -not [string]::IsNullOrWhiteSpace($ExpectedRelayNodePath)){
                    $ownerRaw=Get-RecoveryField $listener 'OwningProcess'
                    $ownerId=0
                    if($null -ne $ownerRaw -and [int]::TryParse([string]$ownerRaw,[ref]$ownerId) -and $ownerId -gt 0){
                        $process=$null
                        try{$process=& $GetProcess $ownerId}catch{$process=$null}
                        if(Test-KomgaRelayListener -Listener $listener -Process $process -ExpectedNodePath $ExpectedRelayNodePath){
                            $isRelay=$true
                        }
                    }
                }
                if($isRelay){$verifiedRelay+=$label}else{$otherLan+=$label}
            }else{
                $privateLan+=$label
            }
            continue
        }
        $other+=$label
    }
    return [pscustomobject]@{
        Port=$Port
        Inspected=$Inspected
        Loopback=@($loopback | Sort-Object -Unique)
        PrivateLan=@($privateLan | Sort-Object -Unique)
        VerifiedRelay=@($verifiedRelay | Sort-Object -Unique)
        OtherLan=@($otherLan | Sort-Object -Unique)
        Wildcard=@($wildcard | Sort-Object -Unique)
        Other=@($other | Sort-Object -Unique)
    }
}

function Format-DeviceSetupListenerStatus {
    param(
        [Parameter(Mandatory=$true)]$Readiness,
        [Parameter(Mandatory=$true)][ValidateSet('Jellyfin','Komga')][string]$Service
    )
    if(-not [bool](Get-RecoveryField $Readiness 'Inspected')){return 'Listener check unavailable'}
    $port=[int](Get-RecoveryField $Readiness 'Port')
    $loopback=@(Get-RecoveryField $Readiness 'Loopback')
    $privateLan=@(Get-RecoveryField $Readiness 'PrivateLan')
    $verifiedRelay=@(Get-RecoveryField $Readiness 'VerifiedRelay')
    $otherLan=@(Get-RecoveryField $Readiness 'OtherLan')
    $wildcard=@(Get-RecoveryField $Readiness 'Wildcard')
    $other=@(Get-RecoveryField $Readiness 'Other')
    $total=$loopback.Count+$privateLan.Count+$verifiedRelay.Count+$otherLan.Count+$wildcard.Count+$other.Count
    if($total -eq 0){return ('Not listening on port {0}' -f $port)}
    $parts=@()
    $hasNonLoopback=(($privateLan.Count+$verifiedRelay.Count+$otherLan.Count+$wildcard.Count+$other.Count) -gt 0)
    if($loopback.Count -gt 0){
        if($hasNonLoopback){
            $parts+='Loopback ('+($loopback -join ', ')+')'
        }else{
            $parts+='Loopback only ('+($loopback -join ', ')+')'
        }
    }
    if($Service -eq 'Jellyfin'){
        if($privateLan.Count -gt 0){$parts+='LAN listener on '+($privateLan -join ', ')}
        if($wildcard.Count -gt 0){$parts+='Wildcard listener '+($wildcard -join ', ')+' (review private binding)'}
        if($other.Count -gt 0){$parts+='Other non-private listener '+($other -join ', ')+' (review)'}
        $text=$parts -join '; '
        if($loopback.Count -gt 0 -and -not $hasNonLoopback){
            $text+=' - Apple TV/Infuse cannot connect until a private LAN listener exists'
        }
        return $text
    }
    if($verifiedRelay.Count -gt 0){
        $relayNote='(verified managed relay)'
        if($loopback.Count -eq 0){$relayNote='(verified managed relay; loopback Komga not listening)'}
        $parts+='Fixed LAN relay '+($verifiedRelay -join ', ')+' '+$relayNote
    }
    if($otherLan.Count -gt 0){$parts+='Private LAN listener '+($otherLan -join ', ')+' (not verified as the managed fixed relay; review)'}
    if($wildcard.Count -gt 0){$parts+='Wildcard listener '+($wildcard -join ', ')+' (review; keep Komga loopback-only or use the fixed relay)'}
    if($other.Count -gt 0){$parts+='Other non-private listener '+($other -join ', ')+' (review)'}
    $text=$parts -join '; '
    if($loopback.Count -gt 0 -and -not $hasNonLoopback){
        $text+=' - iPad/Tachimanga cannot connect until a private LAN listener or fixed relay exists'
    }
    return $text
}

function Get-DeviceSetupConfiguration {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [ValidateRange(1,10)][int]$ProbeTimeoutSeconds=2
    )
    return [pscustomobject]@{
        RepositoryRoot=$RepositoryRoot
        ProbeTimeoutSeconds=$ProbeTimeoutSeconds
        JellyfinPort=18096
        KomgaPort=25601
        KomgaRelayHost='192.168.1.108'
        RelayExpectedNodePath=(Join-Path $RepositoryRoot '.tools\node-v24.24.0-win-x64\node.exe')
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
    $lanProbes=@()
    foreach($address in $addresses){
        $jellyfinLanAvailable=Test-DeviceSetupHttpReachable -Url ('http://{0}:{1}/health' -f $address,$Configuration.JellyfinPort) -TimeoutSeconds $Configuration.ProbeTimeoutSeconds
        if($address -eq $Configuration.KomgaRelayHost){
            $komgaLanAvailable=$relayAvailable
        }else{
            $komgaLanAvailable=Test-DeviceSetupHttpReachable -Url ('http://{0}:{1}/api/v1/claim' -f $address,$Configuration.KomgaPort) -TimeoutSeconds $Configuration.ProbeTimeoutSeconds
        }
        $lanProbes+=[pscustomobject]@{ Address=$address; JellyfinAvailable=$jellyfinLanAvailable; KomgaAvailable=$komgaLanAvailable }
    }
    $jellyfinSnapshot=Get-DeviceSetupListenerSnapshot -Port $Configuration.JellyfinPort
    $komgaSnapshot=Get-DeviceSetupListenerSnapshot -Port $Configuration.KomgaPort
    $jellyfinReadiness=Get-DeviceSetupListenerReadiness -Listeners (Get-RecoveryField $jellyfinSnapshot 'Listeners') -Inspected ([bool](Get-RecoveryField $jellyfinSnapshot 'Inspected')) -Port $Configuration.JellyfinPort
    $komgaReadiness=Get-DeviceSetupListenerReadiness -Listeners (Get-RecoveryField $komgaSnapshot 'Listeners') -Inspected ([bool](Get-RecoveryField $komgaSnapshot 'Inspected')) -Port $Configuration.KomgaPort -GetProcess ${function:Get-DeviceSetupProcessInfo} -ExpectedRelayNodePath $Configuration.RelayExpectedNodePath
    $jellyfinListenerText=Format-DeviceSetupListenerStatus -Readiness $jellyfinReadiness -Service 'Jellyfin'
    $komgaListenerText=Format-DeviceSetupListenerStatus -Readiness $komgaReadiness -Service 'Komga'
    $checkedAt=(Get-Date).ToString('yyyy-MM-dd HH:mm:ss')
    Write-DeviceSetupMessage 'Media Manager - Device Setup'
    Write-DeviceSetupMessage ('Status checked {0} | read-only local checks; bounded HTTP probes ({1}s timeout each). Nothing was started or opened.' -f $checkedAt,$Configuration.ProbeTimeoutSeconds)
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'PC-side readiness layers (each is separate; none proves another device can connect, see libraries, or play/read):'
    Write-DeviceSetupMessage ('  PC loopback probe      Jellyfin  {0}  [{1}]' -f $Configuration.JellyfinUrl,(Format-DeviceSetupAvailability $jellyfinAvailable))
    Write-DeviceSetupMessage ('  PC loopback probe      Komga     {0}  [{1}]' -f $Configuration.KomgaUrl,(Format-DeviceSetupAvailability $komgaAvailable))
    Write-DeviceSetupMessage ('  LAN listener (PC)      Jellyfin  {0}' -f $jellyfinListenerText)
    Write-DeviceSetupMessage ('  LAN listener (PC)      Komga     {0}' -f $komgaListenerText)
    foreach($probe in $lanProbes){
        Write-DeviceSetupMessage ('  PC probe to LAN IP     Jellyfin  http://{0}:{1}/  [{2}]  (from this PC only)' -f $probe.Address,$Configuration.JellyfinPort,(Format-DeviceSetupAvailability $probe.JellyfinAvailable))
        Write-DeviceSetupMessage ('  PC probe to LAN IP     Komga     http://{0}:{1}/  [{2}]  (from this PC only)' -f $probe.Address,$Configuration.KomgaPort,(Format-DeviceSetupAvailability $probe.KomgaAvailable))
    }
    Write-DeviceSetupMessage ('  PC probe fixed relay   Komga     {0}  [{1}]  (from this PC only)' -f $Configuration.KomgaRelayUrl,(Format-DeviceSetupAvailability $relayAvailable))
    Write-DeviceSetupMessage '  Another device -> PC   [NOT VERIFIED here - test on the physical Apple TV/iPad; firewall, Wi-Fi/VLAN and client isolation are untested]'
    Write-DeviceSetupMessage '  Library presence       [NOT CHECKED by these unauthenticated probes - confirm expected items in the PC web UIs [3]/[4]; ./mm.ps1 diag health only shows service health]'
    Write-DeviceSetupMessage '  Client acceptance      Infuse playback [NOT VERIFIED on Apple TV] | Tachimanga reading [NOT VERIFIED on iPad] - manual steps below'
    Write-DeviceSetupMessage ''
    if($addresses.Count -gt 0){
        foreach($address in $addresses){
            Write-DeviceSetupMessage ('Detected private LAN IPv4 on this PC: {0}' -f $address)
            Write-DeviceSetupMessage ('  Apple TV/Infuse: http://{0}:18096/ (needs owner-approved private LAN binding + firewall)' -f $address)
            Write-DeviceSetupMessage ('  iPad/Tachimanga: http://{0}:25601/ or fixed relay http://192.168.1.108:25601/ (needs LAN listener/relay + firewall)' -f $address)
        }
    }else{
        Write-DeviceSetupMessage 'Detected private LAN IPv4 on this PC: none detected (run ipconfig and replace <PC-LAN-IP>)'
        Write-DeviceSetupMessage '  Apple TV/Infuse: http://<PC-LAN-IP>:18096/ (needs owner-approved private LAN binding + firewall)'
        Write-DeviceSetupMessage '  iPad/Tachimanga: http://<PC-LAN-IP>:25601/ or fixed relay http://192.168.1.108:25601/ (needs LAN listener/relay + firewall)'
    }
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'Telegram pairing (choose [1] to open Telegram.cmd):'
    Write-DeviceSetupMessage '  1. Create a new dedicated bot with @BotFather; never reuse an existing bot or one with an active webhook.'
    Write-DeviceSetupMessage '  2. Paste the bot token only at the Telegram.cmd masked prompt. This screen never reads or prints tokens, passwords or pairing codes.'
    Write-DeviceSetupMessage '  3. In the private chat with that bot tap Start and send the exact /pair <code> line shown by Telegram.cmd within five minutes.'
    Write-DeviceSetupMessage '  4. Keep the Telegram window open and send /help to check. BOT_ACTIVE means another listener window is already open.'
    Write-DeviceSetupMessage '  5. If pairing expires, reopen Telegram.cmd for a fresh code. No inbound port or router forwarding is needed.'
    Write-DeviceSetupMessage ''
    Write-DeviceSetupMessage 'Device sign-in and verification (dedicated non-admin viewer accounts only; never use admin/manager credentials on devices):'
    Write-DeviceSetupMessage '  Apple TV - Infuse (Jellyfin): add http://<PC-LAN-IP>:18096/ and sign in with a dedicated non-admin viewer -> confirm expected libraries/items appear (presence only, not playback) -> open a known small sample (e.g. Harbor Lights S01E01) and seek briefly -> confirm it plays on the Apple TV and record what the TV shows (do not assume 4K/HDR/Dolby Vision/Atmos).'
    Write-DeviceSetupMessage '  iPad Mini - Tachimanga (Komga): add http://<PC-LAN-IP>:25601/ or fixed relay http://192.168.1.108:25601/ (relay window open, PC owns 192.168.1.108, iPad on 192.168.1.0/24) with a dedicated non-admin viewer -> confirm Comics/Manga items appear (presence only, not reading) -> open an existing sample and turn a page -> confirm it reads on the iPad (reading-progress sync unverified).'
    Write-DeviceSetupMessage '  If a LAN listener is Loopback only or a PC LAN probe fails, start the PC services first (Media Manager.cmd or scripts/start.ps1) or get owner approval for private binding/firewall; never use 127.0.0.1 on another device.'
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
        Write-DeviceSetupMessage ('  [4] Open Komga web UI ({0})' -f $configuration.KomgaUrl)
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
            }elseif($normalized -eq '4'){
                Start-DeviceSetupWebUi -Url $configuration.KomgaUrl
                Write-DeviceSetupMessage ('Requested the Komga web UI {0} in the default browser.' -f $configuration.KomgaUrl)
            }else{
                Write-DeviceSetupMessage ('Unknown choice: {0}. Enter 1, 2, 3, 4, R or Q.' -f $normalized)
            }
        }catch{
            Write-DeviceSetupMessage ('Action failed: {0}' -f $_.Exception.Message)
        }
    }
}

if($MyInvocation.InvocationName -ne '.'){
    Invoke-DeviceSetup
}

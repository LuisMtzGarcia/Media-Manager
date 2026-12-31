# Opt-in periodic Windows supervision for the managed Media Manager API, worker
# and (only when WEB_CHAT_ORIGIN is configured and the pinned snapshot supports
# it) loopback web chat.
# Dot-sourcing defines functions only and changes nothing.
# The deployment root and manifest of compiled files, scripts and tools are pinned
# explicitly and validated before every supervision cycle or transition.
# -Install registers a separate per-user Scheduled Task for this repository.
# -Status is read-only. -Uninstall removes only a task owned by this repository.
# -Pause/-Resume manage a durable marker checked before every supervision action.
# -Transition explicitly retires verified legacy relative-entry API/worker/web-chat processes.
# -StopManaged stops only verified API/worker/web-chat processes for one pinned deployment
# while supervision is paused (graceful request, bounded wait, verified tree only).
# -Run performs one bounded supervision cycle: verified deployment and volume,
# startup lock, identity-checked adopt/start for API and worker (plus configured
# web chat), with persistent cooldown and cross-run probation for launched/recovered processes.
[CmdletBinding()]
param(
    [switch]$Install,
    [switch]$Uninstall,
    [switch]$Status,
    [switch]$Run,
    [switch]$Scheduled,
    [switch]$Pause,
    [switch]$Resume,
    [switch]$PinDeployment,
    [switch]$Transition,
    [switch]$StopManaged,
    [switch]$CheckStart,
    [string]$DeploymentRoot=$null,
    [string]$StoppingDeploymentRoot='',
    [int]$IntervalMinutes=5,
    [int]$WaitForVolumeSeconds=0,
    [int]$CooldownSeconds=120,
    [int]$MaxCooldownSeconds=1800,
    [int]$StartupLockTimeoutMilliseconds=1000,
    [int]$ProbationSeconds=60,
    [string]$TaskName='MediaManager.ServiceSupervision',
    [string]$PauseReason=''
)
$ErrorActionPreference='Stop'
if(-not (Get-Command Get-RecoveryField -ErrorAction SilentlyContinue)){
    . "$PSScriptRoot\service-recovery.ps1"
}
if(-not (Get-Command Get-JellyfinAllowedAddresses -ErrorAction SilentlyContinue)){
    $jellyfinNetworkScript=Join-Path $PSScriptRoot 'jellyfin-network.ps1'
    if(Test-Path -LiteralPath $jellyfinNetworkScript -PathType Leaf){ . $jellyfinNetworkScript }
}

function Get-ServiceSupervisionDeploymentRequirements {
    return [pscustomobject]@{
        Schema='media-manager-service-supervision-deployment-v1'
        RequiredScripts=@('scripts/service-supervisor.ps1','scripts/service-recovery.ps1','scripts/volume.ps1','scripts/detached-launch.ps1')
        RequiredTools=@('.tools/node-v24.24.0-win-x64/node.exe','.tools/pwsh/pwsh.exe')
        CompiledRoots=@('dist/apps/manager','dist/packages')
        EntryRelativePath='dist/apps/manager/main.js'
        EnvRelativePath='.env'
        NodeRelativePath='.tools/node-v24.24.0-win-x64/node.exe'
        PowerShellRelativePath='.tools/pwsh/pwsh.exe'
        TriggerRepetitionDays=3650
    }
}

function ConvertTo-ServiceSupervisionRelativePath {
    param([AllowNull()][AllowEmptyString()][string]$Path)
    if([string]::IsNullOrWhiteSpace($Path)){throw 'Deployment manifest path is empty'}
    $value=([string]$Path).Trim().Replace('\','/')
    if([IO.Path]::IsPathRooted($value) -or $value.StartsWith('/') -or $value -match '^[A-Za-z]:'){throw "Unsafe deployment path: $Path"}
    foreach($segment in $value.Split('/')){
        if($segment.Length -eq 0 -or $segment -eq '.' -or $segment -eq '..'){throw "Unsafe deployment path: $Path"}
    }
    return $value
}

function Get-ServiceSupervisionItemLinkType {
    param($Item)
    if($null -eq $Item){return ''}
    $property=$Item.PSObject.Properties['LinkType']
    if($null -eq $property){return ''}
    return [string]$property.Value
}

function Test-ServiceSupervisionReparseItem {
    param($Item)
    if($null -eq $Item){return $false}
    return (((([int]$Item.Attributes) -band ([int][IO.FileAttributes]::ReparsePoint))) -ne 0)
}

function Get-ServiceSupervisionResourceRoot {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $canonicalRoot=Get-RecoveryCanonicalPath -Path $DeploymentRoot
    $parent=[IO.Path]::GetDirectoryName($canonicalRoot)
    if(-not [string]::IsNullOrEmpty($parent)){
        $parentLeaf=[IO.Path]::GetFileName($parent)
        $grandparent=[IO.Path]::GetDirectoryName($parent)
        if($parentLeaf -ieq '.data' -and -not [string]::IsNullOrEmpty($grandparent)){return $grandparent}
    }
    return $canonicalRoot
}

function Test-ServiceSupervisionTrustedResourceLink {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)][string]$Segment
    )
    if(@('.tools','.runtime','migrations') -notcontains $Segment.ToLowerInvariant()){return $false}
    try{
        $resourceRoot=Get-ServiceSupervisionResourceRoot -DeploymentRoot $DeploymentRoot
        $expected=Join-Path $resourceRoot $Segment
        if(-not (Test-Path -LiteralPath $expected -PathType Container)){return $false}
        $actualCanonical=Get-RecoveryCanonicalPath -Path (Join-Path $DeploymentRoot $Segment)
        $expectedCanonical=Get-RecoveryCanonicalPath -Path $expected
        return (Test-RecoveryPathEqual $actualCanonical $expectedCanonical)
    }catch{return $false}
}

function Test-ServiceSupervisionTrustedEnvHardlink {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)][string]$Path
    )
    try{
        $resourceRoot=Get-ServiceSupervisionResourceRoot -DeploymentRoot $DeploymentRoot
        $expected=Join-Path $resourceRoot '.env'
        if(-not (Test-Path -LiteralPath $expected -PathType Leaf)){return $false}
        $actualIdentity=Get-RecoveryFileIdentity -Path $Path
        $expectedIdentity=Get-RecoveryFileIdentity -Path $expected
        return [string]::Equals([string]$actualIdentity,[string]$expectedIdentity,[StringComparison]::OrdinalIgnoreCase)
    }catch{return $false}
}

function Test-ServiceSupervisionNativeRootLinks {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $root=[IO.Path]::GetFullPath($DeploymentRoot)
    $rootEnd=[IO.Path]::GetPathRoot($root)
    if($root.Length -gt $rootEnd.Length){$root=$root.TrimEnd([char[]]@('\','/'))}
    try{$items=@(Get-ChildItem -LiteralPath $root -Force -ErrorAction Stop)}catch{return $false}
    foreach($item in $items){
        $name=[string]$item.Name
        $linkType=Get-ServiceSupervisionItemLinkType $item
        $reparse=Test-ServiceSupervisionReparseItem $item
        if(-not $reparse -and [string]::IsNullOrEmpty($linkType)){continue}
        if($name -ieq '.env'){
            if($reparse -or $linkType -ine 'HardLink' -or $item.PSIsContainer){return $false}
            if(-not (Test-ServiceSupervisionTrustedEnvHardlink -DeploymentRoot $root -Path ([string]$item.FullName))){return $false}
            continue
        }
        if($name -ieq '.tools' -or $name -ieq '.runtime' -or $name -ieq 'migrations'){
            if($linkType -ine 'Junction' -or -not $item.PSIsContainer){return $false}
            if(-not (Test-ServiceSupervisionTrustedResourceLink -DeploymentRoot $root -Segment $name)){return $false}
            continue
        }
        return $false
    }
    return $true
}

function Get-ServiceSupervisionDeploymentKey {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $canonical=Get-RecoveryCanonicalPathOrFull $DeploymentRoot
    if($env:OS -eq 'Windows_NT'){$canonical=$canonical.ToLowerInvariant()}
    $sha=[Security.Cryptography.SHA256]::Create()
    try{$digest=$sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($canonical))}finally{$sha.Dispose()}
    return (([BitConverter]::ToString($digest)).Replace('-','').Substring(0,16).ToLowerInvariant())
}

function Get-ServiceSupervisionNativePathState {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [AllowNull()][AllowEmptyString()][string]$RelativePath='',
        [bool]$IsFile=$true,
        [bool]$Hash=$false
    )
    $missing=[pscustomobject]@{ Exists=$false; Container=$false; Safe=$false; Bytes=[int64]0; Sha256=''; FullName=$null }
    $root=[IO.Path]::GetFullPath($DeploymentRoot)
    $rootEnd=[IO.Path]::GetPathRoot($root)
    if($root.Length -gt $rootEnd.Length){$root=$root.TrimEnd([char[]]@('\','/'))}
    try{$item=Get-Item -LiteralPath $root -Force -ErrorAction Stop}catch{return $missing}
    if($null -eq $item){return $missing}
    $safe=$true
    $rootLinkType=Get-ServiceSupervisionItemLinkType $item
    if(-not [string]::IsNullOrEmpty($rootLinkType) -or (Test-ServiceSupervisionReparseItem $item)){$safe=$false}
    $current=$root
    $normalized=$RelativePath
    if(![string]::IsNullOrWhiteSpace($normalized)){
        $segmentIndex=0
        foreach($segment in $normalized.Replace('\','/').Split('/')){
            if($segment.Length -eq 0 -or $segment -eq '.' -or $segment -eq '..'){return $missing}
            $current=Join-Path $current $segment
            try{$next=Get-Item -LiteralPath $current -Force -ErrorAction Stop}catch{return $missing}
            if($null -eq $next){return $missing}
            $linkType=Get-ServiceSupervisionItemLinkType $next
            $reparse=Test-ServiceSupervisionReparseItem $next
            if($reparse -or (-not [string]::IsNullOrEmpty($linkType) -and $linkType -ine 'HardLink')){
                $allowed=$false
                if($segmentIndex -eq 0 -and $linkType -ieq 'Junction' -and $next.PSIsContainer){
                    if(Test-ServiceSupervisionTrustedResourceLink -DeploymentRoot $root -Segment $segment){$allowed=$true}
                }
                if(-not $allowed){$safe=$false}
            }elseif($linkType -ieq 'HardLink'){
                $allowed=$false
                if($segmentIndex -eq 0 -and $segment -ieq '.env' -and $IsFile){
                    if(Test-ServiceSupervisionTrustedEnvHardlink -DeploymentRoot $root -Path $current){$allowed=$true}
                }
                if(-not $allowed){$safe=$false}
            }
            $item=$next
            $segmentIndex++
        }
    }else{
        if($safe -and (($item -is [IO.DirectoryInfo]) -or ($null -ne $item.PSObject.Properties['PSIsContainer'] -and $item.PSIsContainer -eq $true))){
            if(-not (Test-ServiceSupervisionNativeRootLinks -DeploymentRoot $root)){$safe=$false}
        }
    }
    $container=$false
    if($item -is [IO.DirectoryInfo]){$container=$true}
    elseif($null -ne $item.PSObject.Properties['PSIsContainer'] -and $item.PSIsContainer -eq $true){$container=$true}
    if($IsFile -and $container){return [pscustomobject]@{ Exists=$true; Container=$true; Safe=$safe; Bytes=[int64]0; Sha256=''; FullName=[string]$item.FullName }}
    $bytes=[int64]0
    if(!$container){
        try{$bytes=[int64]$item.Length}catch{$bytes=[int64]0}
    }
    $sha=''
    if($Hash -and !$container -and $normalized.Replace('\','/') -ine '.env'){
        try{
            $hashResult=Get-FileHash -LiteralPath $current -Algorithm SHA256 -ErrorAction Stop
            $sha=([string]$hashResult.Hash).ToLowerInvariant()
        }catch{
            return [pscustomobject]@{ Exists=$true; Container=$container; Safe=$false; Bytes=$bytes; Sha256=''; FullName=[string]$item.FullName }
        }
    }
    return [pscustomobject]@{
        Exists=$true
        Container=$container
        Safe=$safe
        Bytes=$bytes
        Sha256=$sha
        FullName=[string]$item.FullName
    }
}

function Get-ServiceSupervisionNativeCompiledFiles {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    $requirements=Get-ServiceSupervisionDeploymentRequirements
    $root=[IO.Path]::GetFullPath($DeploymentRoot)
    $rootEnd=[IO.Path]::GetPathRoot($root)
    if($root.Length -gt $rootEnd.Length){$root=$root.TrimEnd([char[]]@('\','/'))}
    $files=@()
    foreach($compiledRoot in @($requirements.CompiledRoots)){
        $directory=Join-Path $root ($compiledRoot.Replace('/','\'))
        if(!(Test-Path -LiteralPath $directory -PathType Container)){continue}
        try{$items=@(Get-ChildItem -LiteralPath $directory -Recurse -File -Force -ErrorAction Stop)}catch{continue}
        foreach($item in $items){
            $full=[IO.Path]::GetFullPath([string]$item.FullName)
            if($full.Length -le $root.Length){continue}
            if(!$full.StartsWith($root,[StringComparison]::OrdinalIgnoreCase)){continue}
            $relative=$full.Substring($root.Length).TrimStart([char[]]@('\','/')).Replace('\','/')
            $files+=$relative
        }
    }
    return @($files | Sort-Object -Unique)
}

function Resolve-ServiceSupervisionDeploymentRoot {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($DeploymentRoot)){throw 'Deployment root is required'}
    $resolve=Get-RecoveryAdapter $Adapters 'ResolveDeploymentRoot' {
        param($path)
        $resolved=(Resolve-Path -LiteralPath $path -ErrorAction Stop).Path
        $item=Get-Item -LiteralPath $resolved -Force -ErrorAction Stop
        if($null -eq $item -or -not $item.PSIsContainer){throw "Deployment root unavailable: $path"}
        $linkType=''
        $linkProperty=$item.PSObject.Properties['LinkType']
        if($null -ne $linkProperty){$linkType=[string]$linkProperty.Value}
        if(-not [string]::IsNullOrEmpty($linkType) -or ((([int]$item.Attributes) -band ([int][IO.FileAttributes]::ReparsePoint)) -ne 0)){
            throw "Deployment root unavailable: $path"
        }
        return (Get-RecoveryCanonicalPath -Path $resolved)
    }
    $resolved=$null
    try{$resolved=[string](& $resolve $DeploymentRoot)}catch{
        throw "Deployment root unavailable: $DeploymentRoot"
    }
    if([string]::IsNullOrWhiteSpace($resolved)){throw "Deployment root unavailable: $DeploymentRoot"}
    return $resolved.TrimEnd([char[]]@('\','/'))
}

function Get-ServiceSupervisionConfiguration {
    param([Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot)
    $root=$DeploymentRoot.TrimEnd([char[]]@('\','/'))
    $runtime=Join-Path $root '.runtime'
    $scripts=Join-Path $root 'scripts'
    $apiIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'api'
    $workerIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'worker'
    $webChatIdentity=Get-RecoveryDeploymentLaunchIdentity -RepositoryRoot $root -Role 'web-chat'
    $deploymentKey=Get-ServiceSupervisionDeploymentKey -DeploymentRoot $root
    $powerShellPath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root '.tools') 'pwsh\pwsh.exe')
    $apiPort=Get-RecoveryRehearsalPort -Name 'API_PORT' -Default 3210
    $webChatConfigured=Test-RecoveryWebChatConfigured -DeploymentRoot $root
    $webChatPort=3220
    if(Test-RecoveryRehearsalMode){
        $webChatRaw=[Environment]::GetEnvironmentVariable('MM_REHEARSAL_WEB_CHAT_PORT')
        if($webChatConfigured -or -not [string]::IsNullOrWhiteSpace($webChatRaw)){
            $webChatPort=Get-RecoveryRehearsalPort -Name 'WEB_CHAT_PORT' -Default 3220
        }else{
            $webChatPort=0
        }
    }
    return [pscustomobject]@{
        DeploymentRoot=$root
        DeploymentKey=$deploymentKey
        RuntimeDirectory=$runtime
        ScriptPath=(Join-Path $scripts 'service-supervisor.ps1')
        DeploymentManifestFile=(Join-Path $runtime ('service-supervision.deployment.'+$deploymentKey+'.json'))
        PauseFile=(Join-Path $runtime 'service-supervision.pause')
        StoppedFile=(Join-Path $runtime 'service-supervision.stopped')
        StateFile=(Join-Path $runtime 'service-supervision.json')
        FastStateFile=(Join-Path $runtime 'service-supervision.fast.json')
        LastRunFile=(Join-Path $runtime 'service-supervision.last-run.json')
        LogFile=(Join-Path $runtime 'service-supervision.log')
        NodeRelativePath='.tools/node-v24.24.0-win-x64/node.exe'
        PowerShellRelativePath='.tools/pwsh/pwsh.exe'
        NodePath=$apiIdentity.NodePath
        PowerShellPath=$powerShellPath
        EntryRelativePath=$apiIdentity.EntryRelativePath
        EntryPath=$apiIdentity.EntryPath
        EnvFile=$apiIdentity.EnvFile
        ApiPidFile=(Join-Path $runtime 'api.pid')
        ApiOutputLog=(Join-Path $runtime 'api.log')
        ApiErrorLog=(Join-Path $runtime 'api-error.log')
        WorkerPidFile=(Join-Path $runtime 'worker.pid')
        WorkerOutputLog=(Join-Path $runtime 'worker.log')
        WorkerErrorLog=(Join-Path $runtime 'worker-error.log')
        ApiArguments=$apiIdentity.LaunchArguments
        WorkerArguments=$workerIdentity.LaunchArguments
        WebChatArguments=$webChatIdentity.LaunchArguments
        ApiLegacyArguments=$apiIdentity.LegacyArguments
        WorkerLegacyArguments=$workerIdentity.LegacyArguments
        WebChatLegacyArguments=$webChatIdentity.LegacyArguments
        ApiPort=$apiPort
        ApiProbeUrl="http://127.0.0.1:$apiPort/v1/diagnostics"
        WebChatPidFile=(Join-Path $runtime 'web-chat.pid')
        WebChatOutputLog=(Join-Path $runtime 'web-chat.log')
        WebChatErrorLog=(Join-Path $runtime 'web-chat-error.log')
        WebChatPort=$webChatPort
        WebChatProbeUrl="http://127.0.0.1:$webChatPort/healthz"
        WebChatConfigured=$webChatConfigured
    }
}

function Set-ServiceSupervisionChildPath {
    param(
        [Parameter(Mandatory=$true)][string]$NodePath,
        [Parameter(Mandatory=$true)][string]$PowerShellPath
    )
    $candidates=@()
    $nodeDirectory=[IO.Path]::GetDirectoryName($NodePath)
    if(-not [string]::IsNullOrEmpty($nodeDirectory)){
        $candidates+=$nodeDirectory
        $toolsRoot=[IO.Path]::GetDirectoryName($nodeDirectory)
        if(-not [string]::IsNullOrEmpty($toolsRoot)){
            $candidates+=(Join-Path $toolsRoot 'node_modules\.bin')
            $candidates+=(Join-Path $toolsRoot 'pgsql\bin')
        }
    }
    $powerShellDirectory=[IO.Path]::GetDirectoryName($PowerShellPath)
    if(-not [string]::IsNullOrEmpty($powerShellDirectory)){$candidates+=$powerShellDirectory}
    if(-not [string]::IsNullOrEmpty($toolsRoot)){
        foreach($relativeToolDirectory in @('redis\Memurai','java\bin','Prowlarr','FlareSolverr\flaresolverr')){
            $candidates+=(Join-Path $toolsRoot $relativeToolDirectory)
        }
    }
    $valid=@()
    foreach($candidate in $candidates){
        if([string]::IsNullOrWhiteSpace($candidate)){continue}
        if(-not (Test-Path -LiteralPath $candidate -PathType Container)){continue}
        $full=[IO.Path]::GetFullPath($candidate)
        $seen=$false
        foreach($existing in $valid){
            if(Test-RecoveryPathEqual $existing $full){$seen=$true;break}
        }
        if(-not $seen){$valid+=$full}
    }
    if($valid.Count -eq 0){return}
    $current=[Environment]::GetEnvironmentVariable('Path','Process')
    if($null -eq $current){$current=''}
    $value=($valid -join ';')
    if($current.Length -gt 0){$value=$value+';'+$current}
    [Environment]::SetEnvironmentVariable('Path',$value,'Process')
}

function Set-ServiceSupervisionProviderEnvironment {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    if(-not (Test-Path -LiteralPath $DeploymentRoot -PathType Container)){return}
    $runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $DeploymentRoot
    $configPath=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'indexer\config.xml'
    if(-not (Test-Path -LiteralPath $configPath -PathType Leaf)){return}
    try{$xml=([xml](Get-Content -Raw -LiteralPath $configPath)).Config}catch{throw 'Check private indexer settings'}
    if($xml.BindAddress -ne '127.0.0.1' -or $xml.Port -ne '9696' -or $xml.ApiKey -notmatch '^[a-f0-9]{32}$' -or $xml.AuthenticationMethod -ne 'Forms' -or $xml.AuthenticationRequired -ne 'Enabled'){throw 'Check private indexer settings'}
    $env:PROWLARR_KEY=[string]$xml.ApiKey
}

function Assert-ServiceSupervisionCycleSettings {
    param(
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60
    )
    if($WaitForVolumeSeconds -lt 0 -or $WaitForVolumeSeconds -gt 86400){throw 'WaitForVolumeSeconds must be between 0 and 86400'}
    if($CooldownSeconds -lt 1 -or $CooldownSeconds -gt 86400){throw 'CooldownSeconds must be between 1 and 86400'}
    if($MaxCooldownSeconds -lt $CooldownSeconds -or $MaxCooldownSeconds -gt 604800){throw 'MaxCooldownSeconds must be between CooldownSeconds and 604800'}
    if($StartupLockTimeoutMilliseconds -lt 0 -or $StartupLockTimeoutMilliseconds -gt 60000){throw 'StartupLockTimeoutMilliseconds must be between 0 and 60000'}
    if($ProbationSeconds -lt 1 -or $ProbationSeconds -gt 86400){throw 'ProbationSeconds must be between 1 and 86400'}
}

function Resolve-ServiceSupervisionPowerShellPath {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $getPath=Get-RecoveryAdapter $Adapters 'GetDeploymentPathState' ${function:Get-ServiceSupervisionNativePathState}
    $state=& $getPath $root $config.PowerShellRelativePath $true $false
    if($null -eq $state -or -not $state.Exists -or $state.Container -or -not $state.Safe){
        throw 'Bundled PowerShell 7 (pwsh.exe) is required at .tools\pwsh\pwsh.exe under the deployment root.'
    }
    return $config.PowerShellPath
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

function Get-ServiceSupervisionBootUptimeMilliseconds {
    try{
        $ticks64=[Environment]::TickCount64
        if($null -ne $ticks64 -and [int64]$ticks64 -ge 0){return [int64]$ticks64}
    }catch{}
    try{
        $ticks=[int64][Environment]::TickCount
        if($ticks -lt 0){$ticks=$ticks+[int64]4294967296}
        return $ticks
    }catch{return [int64]0}
}

function Get-ServiceSupervisionEnsureRuntimeAdapter {
    param([hashtable]$Adapters)
    return Get-RecoveryAdapter $Adapters 'EnsureRuntime' {
        param($directory)
        if(!(Test-Path -LiteralPath $directory -PathType Container)){
            New-Item -ItemType Directory -Path $directory -Force | Out-Null
        }
    }
}

function Register-ServiceSupervisionDeployment {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $requirements=Get-ServiceSupervisionDeploymentRequirements
    $getPath=Get-RecoveryAdapter $Adapters 'GetDeploymentPathState' ${function:Get-ServiceSupervisionNativePathState}
    $rootState=& $getPath $root '' $false $false
    if($null -eq $rootState -or -not $rootState.Exists -or -not $rootState.Container -or -not $rootState.Safe){
        throw "Deployment root unavailable or unsafe: $root"
    }
    foreach($resourceDirectory in @('.runtime','migrations')){
        $directoryState=& $getPath $root $resourceDirectory $false $false
        if($null -ne $directoryState -and $directoryState.Exists -and ((-not $directoryState.Container) -or (-not $directoryState.Safe))){
            throw "Deployment directory unavailable or unsafe: $resourceDirectory"
        }
    }
    $enumerate=Get-RecoveryAdapter $Adapters 'EnumerateCompiledFiles' { param($rootPath) Get-ServiceSupervisionNativeCompiledFiles -DeploymentRoot $rootPath }
    $compiledRaw=@(& $enumerate $root | Where-Object { $null -ne $_ })
    $compiled=@()
    foreach($item in $compiledRaw){ $compiled+=ConvertTo-ServiceSupervisionRelativePath ([string]$item) }
    $compiled=@($compiled | Sort-Object -Unique)
    if($compiled.Count -eq 0){throw 'No compiled deployment files found under dist/apps/manager or dist/packages'}
    if(@($compiled | Where-Object { $_ -ceq $requirements.EntryRelativePath }).Count -lt 1){
        throw 'Compiled deployment entry missing: dist/apps/manager/main.js'
    }
    $required=@()
    foreach($item in @($requirements.RequiredScripts)+@($requirements.RequiredTools)+@($compiled)){
        $normalized=ConvertTo-ServiceSupervisionRelativePath ([string]$item)
        if($required -notcontains $normalized){$required+=$normalized}
    }
    $sortedRequired=@($required | Sort-Object)
    $fileEntries=@()
    foreach($relativePath in $sortedRequired){
        $state=& $getPath $root $relativePath $true $true
        if($null -eq $state -or -not $state.Exists -or $state.Container -or -not $state.Safe){
            throw "Required deployment file unavailable or unsafe: $relativePath"
        }
        $sha=[string]$state.Sha256
        if($sha -notmatch '^[0-9A-Fa-f]{64}$'){throw "Deployment file checksum unavailable: $relativePath"}
        $bytes=[int64]0
        try{$bytes=[int64]$state.Bytes}catch{throw "Deployment file size unavailable: $relativePath"}
        if($bytes -lt 0){throw "Deployment file size invalid: $relativePath"}
        $fileEntries+=[pscustomobject][ordered]@{
            relativePath=$relativePath
            bytes=$bytes
            sha256=$sha.ToLowerInvariant()
        }
    }
    $envState=& $getPath $root $requirements.EnvRelativePath $true $false
    if($null -eq $envState -or -not $envState.Exists -or $envState.Container -or -not $envState.Safe){
        throw 'Deployment env file missing or unsafe: .env'
    }
    $nowUnix=Get-RecoveryAdapter $Adapters 'NowUnixSeconds' ${function:Get-ServiceSupervisionUtcUnixSeconds}
    $nowSeconds=[int64](& $nowUnix)
    $manifest=[pscustomobject][ordered]@{
        schema=$requirements.Schema
        deploymentRoot=$root
        pinnedAtEpochSeconds=$nowSeconds
        entryRelativePath=$requirements.EntryRelativePath
        envRelativePath=$requirements.EnvRelativePath
        nodeRelativePath=$requirements.NodeRelativePath
        powershellRelativePath=$requirements.PowerShellRelativePath
        compiledRoots=@($requirements.CompiledRoots)
        files=@($fileEntries)
    }
    $json=ConvertTo-Json -InputObject $manifest -Depth 8 -Compress
    $ensureRuntime=Get-ServiceSupervisionEnsureRuntimeAdapter -Adapters $Adapters
    & $ensureRuntime $config.RuntimeDirectory
    $writeManifest=Get-RecoveryAdapter $Adapters 'WriteDeploymentManifest' {
        param($path,$content)
        Write-ServiceSupervisionTextFile -Path $path -Text $content
    }
    & $writeManifest $config.DeploymentManifestFile $json
    return [pscustomobject]@{
        Status='Pinned'
        DeploymentRoot=$root
        ManifestFile=$config.DeploymentManifestFile
        FileCount=$fileEntries.Count
        CompiledFileCount=$compiled.Count
    }
}

function Assert-ServiceSupervisionDeployment {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{},
        [switch]$MetadataOnly
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $requirements=Get-ServiceSupervisionDeploymentRequirements
    $getPath=Get-RecoveryAdapter $Adapters 'GetDeploymentPathState' ${function:Get-ServiceSupervisionNativePathState}
    $rootState=& $getPath $root '' $false $false
    if($null -eq $rootState -or -not $rootState.Exists -or -not $rootState.Container -or -not $rootState.Safe){
        throw "Deployment root unavailable or unsafe: $root"
    }
    foreach($resourceDirectory in @('.runtime','migrations')){
        $directoryState=& $getPath $root $resourceDirectory $false $false
        if($null -ne $directoryState -and $directoryState.Exists -and ((-not $directoryState.Container) -or (-not $directoryState.Safe))){
            throw "Deployment directory unavailable or unsafe: $resourceDirectory"
        }
    }
    $readManifest=Get-RecoveryAdapter $Adapters 'ReadDeploymentManifest' {
        param($path)
        if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
        try{return [IO.File]::ReadAllText($path)}catch{return $null}
    }
    $raw=& $readManifest $config.DeploymentManifestFile
    if([string]::IsNullOrWhiteSpace([string]$raw)){
        throw "Deployment manifest missing or unreadable for $root; run -PinDeployment first"
    }
    $parsed=$null
    try{$parsed=ConvertFrom-Json -InputObject ([string]$raw) -ErrorAction Stop}catch{throw 'Invalid deployment manifest JSON'}
    if($null -eq $parsed){throw 'Invalid deployment manifest'}
    if([string](Get-RecoveryField $parsed 'schema') -cne $requirements.Schema){throw 'Unsupported deployment manifest schema'}
    if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $parsed 'deploymentRoot')) $root)){
        throw 'Deployment root does not match the pinned deployment manifest'
    }
    $filesRaw=@((Get-RecoveryField $parsed 'files') | Where-Object { $null -ne $_ })
    if($filesRaw.Count -lt 1){throw 'Deployment manifest has no files'}
    $entries=@{}
    $orderedEntries=@()
    foreach($entry in $filesRaw){
        $relativePath=ConvertTo-ServiceSupervisionRelativePath ([string](Get-RecoveryField $entry 'relativePath'))
        if($entries.ContainsKey($relativePath)){throw "Duplicate deployment manifest path: $relativePath"}
        $sha=[string](Get-RecoveryField $entry 'sha256')
        if($sha -notmatch '^[0-9A-Fa-f]{64}$'){throw "Invalid deployment checksum in manifest: $relativePath"}
        $bytesRaw=Get-RecoveryField $entry 'bytes'
        if($null -eq $bytesRaw){throw "Invalid deployment size in manifest: $relativePath"}
        $bytes=[int64]0
        try{$bytes=[int64]$bytesRaw}catch{throw "Invalid deployment size in manifest: $relativePath"}
        if($bytes -lt 0){throw "Invalid deployment size in manifest: $relativePath"}
        $parsedEntry=[pscustomobject]@{ RelativePath=$relativePath; Bytes=$bytes; Sha256=$sha.ToLowerInvariant() }
        $entries[$relativePath]=$parsedEntry
        $orderedEntries+=$parsedEntry
    }
    $allowedRequired=@{}
    foreach($item in @($requirements.RequiredScripts)+@($requirements.RequiredTools)){
        $allowedRequired[(ConvertTo-ServiceSupervisionRelativePath ([string]$item))]=$true
    }
    $compiledRoots=@()
    foreach($item in @($requirements.CompiledRoots)){ $compiledRoots+=(ConvertTo-ServiceSupervisionRelativePath ([string]$item)) }
    foreach($entry in $orderedEntries){
        $relativePath=$entry.RelativePath
        $isCompiled=$false
        foreach($compiledRoot in $compiledRoots){
            if($relativePath.StartsWith($compiledRoot+'/',[StringComparison]::OrdinalIgnoreCase)){$isCompiled=$true}
        }
        if(-not $allowedRequired.ContainsKey($relativePath) -and -not $isCompiled){
            throw "Unexpected deployment manifest entry: $relativePath"
        }
    }
    foreach($item in @($requirements.RequiredScripts)+@($requirements.RequiredTools)){
        $requiredPath=ConvertTo-ServiceSupervisionRelativePath ([string]$item)
        if(-not $entries.ContainsKey($requiredPath)){throw "Deployment manifest missing required script or tool: $requiredPath"}
    }
    if(-not $entries.ContainsKey($requirements.EntryRelativePath)){
        throw 'Deployment manifest missing compiled entry: dist/apps/manager/main.js'
    }
    $enumerate=Get-RecoveryAdapter $Adapters 'EnumerateCompiledFiles' { param($rootPath) Get-ServiceSupervisionNativeCompiledFiles -DeploymentRoot $rootPath }
    $compiledRaw=@(& $enumerate $root | Where-Object { $null -ne $_ })
    $compiled=@()
    foreach($item in $compiledRaw){ $compiled+=ConvertTo-ServiceSupervisionRelativePath ([string]$item) }
    $compiled=@($compiled | Sort-Object -Unique)
    $manifestCompiled=@()
    foreach($entry in $orderedEntries){
        $relativePath=$entry.RelativePath
        foreach($compiledRoot in $compiledRoots){
            if($relativePath.StartsWith($compiledRoot+'/',[StringComparison]::OrdinalIgnoreCase)){$manifestCompiled+=$relativePath}
        }
    }
    $manifestCompiled=@($manifestCompiled | Sort-Object -Unique)
    if($compiled.Count -ne $manifestCompiled.Count){
        throw 'Compiled files differ from the pinned manifest; re-run -PinDeployment after a controlled build'
    }
    foreach($relativePath in $manifestCompiled){
        if(@($compiled | Where-Object { $_ -ieq $relativePath }).Count -ne 1){
            throw 'Compiled files differ from the pinned manifest; re-run -PinDeployment after a controlled build'
        }
    }
    foreach($relativePath in $compiled){
        if(@($manifestCompiled | Where-Object { $_ -ieq $relativePath }).Count -ne 1){
            throw 'Compiled files differ from the pinned manifest; re-run -PinDeployment after a controlled build'
        }
    }
    foreach($entry in $orderedEntries){
        $hashFile=(-not $MetadataOnly)
        $state=& $getPath $root $entry.RelativePath $true $hashFile
        if($null -eq $state -or -not $state.Exists -or $state.Container -or -not $state.Safe){
            throw "Deployment file unavailable or unsafe: $($entry.RelativePath)"
        }
        $actualBytes=[int64]0
        try{$actualBytes=[int64]$state.Bytes}catch{throw "Deployment file size unavailable: $($entry.RelativePath)"}
        if($actualBytes -ne [int64]$entry.Bytes){
            throw "Deployment file size changed: $($entry.RelativePath); re-run -PinDeployment after a controlled build"
        }
        if(-not $MetadataOnly){
            $actualSha=[string]$state.Sha256
            if($actualSha -notmatch '^[0-9A-Fa-f]{64}$' -or $actualSha.ToLowerInvariant() -cne $entry.Sha256){
                throw "Deployment file checksum changed: $($entry.RelativePath); re-run -PinDeployment after a controlled build"
            }
        }
    }
    $envState=& $getPath $root $requirements.EnvRelativePath $true $false
    if($null -eq $envState -or -not $envState.Exists -or $envState.Container -or -not $envState.Safe){
        throw 'Deployment env file missing or unsafe: .env'
    }
    return [pscustomobject]@{
        DeploymentRoot=$root
        Configuration=$config
        Manifest=$parsed
        Requirements=$requirements
    }
}

function Get-ServiceSupervisionHeadlessHostPath {
    $systemRoot=$env:SystemRoot
    if([string]::IsNullOrWhiteSpace($systemRoot)){$systemRoot='C:\Windows'}
    return (Join-Path (Join-Path $systemRoot 'System32') 'conhost.exe')
}

function Set-ServiceSupervisionLowPriority {
    param([hashtable]$Adapters=@{})
    $set=Get-RecoveryAdapter $Adapters 'SetLowPriority' {
        try{
            [Diagnostics.Process]::GetCurrentProcess().PriorityClass=[Diagnostics.ProcessPriorityClass]::BelowNormal
            return $true
        }catch{return $false}
    }
    return [bool](& $set)
}

function Get-ServiceSupervisionCurrentUserId {
    param([hashtable]$Adapters=@{})
    $current=Get-RecoveryAdapter $Adapters 'CurrentUserId' {
        return [Security.Principal.WindowsIdentity]::GetCurrent().Name
    }
    return [string](& $current)
}

function ConvertFrom-ServiceSupervisionIsoDurationSeconds {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    if([string]::IsNullOrWhiteSpace($Text)){return $null}
    $match=[regex]::Match($Text,'^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$')
    if(-not $match.Success){return $null}
    $days=[int64]0
    $hours=[int64]0
    $minutes=[int64]0
    $seconds=[int64]0
    if($match.Groups[1].Success){$days=[int64]$match.Groups[1].Value}
    if($match.Groups[2].Success){$hours=[int64]$match.Groups[2].Value}
    if($match.Groups[3].Success){$minutes=[int64]$match.Groups[3].Value}
    if($match.Groups[4].Success){$seconds=[int64]$match.Groups[4].Value}
    return (($days*86400)+($hours*3600)+($minutes*60)+$seconds)
}

function ConvertFrom-ServiceSupervisionCommandLine {
    param([AllowNull()][AllowEmptyString()][string]$Text)
    $tokens=@()
    if([string]::IsNullOrWhiteSpace($Text)){return $tokens}
    $current=New-Object System.Text.StringBuilder
    $inQuotes=$false
    for($index=0;$index -lt $Text.Length;$index++){
        $character=$Text[$index]
        if($character -eq '"'){
            $inQuotes=-not $inQuotes
            continue
        }
        if([char]::IsWhiteSpace($character) -and -not $inQuotes){
            if($current.Length -gt 0){
                $tokens+=$current.ToString()
                [void]$current.Clear()
            }
            continue
        }
        [void]$current.Append($character)
    }
    if($current.Length -gt 0){$tokens+=$current.ToString()}
    return $tokens
}

function Test-ServiceSupervisionScriptInvocation {
    param(
        [AllowNull()][AllowEmptyString()][string]$Arguments,
        [Parameter(Mandatory=$true)][string]$ScriptPath
    )
    if([string]::IsNullOrWhiteSpace($Arguments)){return $false}
    $tokens=@(ConvertFrom-ServiceSupervisionCommandLine -Text $Arguments)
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

function Get-ServiceSupervisionTaskActionList {
    param($Task)
    if($null -eq $Task){return @()}
    $actionsRaw=Get-RecoveryField $Task 'Actions'
    if($null -ne $actionsRaw){
        return @($actionsRaw | Where-Object { $null -ne $_ })
    }
    $flatExecute=Get-RecoveryField $Task 'Execute'
    if($null -ne $flatExecute){
        return @([pscustomobject]@{
            Execute=[string]$flatExecute
            Arguments=[string](Get-RecoveryField $Task 'Arguments')
            WorkingDirectory=[string](Get-RecoveryField $Task 'WorkingDirectory')
        })
    }
    return @()
}

function Get-ServiceSupervisionNativeTask {
    param([Parameter(Mandatory=$true)][string]$Name)
    $task=$null
    try{$task=Get-ScheduledTask -TaskName $Name -ErrorAction Stop}catch{return $null}
    $actions=@()
    foreach($action in @($task.Actions)){
        if($null -eq $action){continue}
        $actions+=[pscustomobject]@{
            Execute=[string]$action.Execute
            Arguments=[string]$action.Arguments
            WorkingDirectory=[string]$action.WorkingDirectory
        }
    }
    $principalUserId=''
    $principalLogon=''
    $principalRunLevel=''
    if($null -ne $task.Principal){
        $principalUserId=[string]$task.Principal.UserId
        $principalLogon=[string]$task.Principal.LogonType
        $principalRunLevel=[string]$task.Principal.RunLevel
    }
    $principal=[pscustomobject]@{
        UserId=$principalUserId
        LogonType=$principalLogon
        RunLevel=$principalRunLevel
    }
    $triggers=@()
    foreach($trigger in @($task.Triggers)){
        if($null -eq $trigger){continue}
        $kind='Unknown'
        if($null -ne $trigger.CimClass){
            $className=[string]$trigger.CimClass.CimClassName
            if($className -match '(?i)TimeTrigger'){$kind='Once'}
            elseif($className -match '(?i)LogonTrigger'){$kind='AtLogOn'}
            elseif($className -match '(?i)BootTrigger'){$kind='AtStartup'}
            elseif($className -match '(?i)DailyTrigger'){$kind='Daily'}
        }
        $triggerEnabled=$true
        if($null -ne $trigger.PSObject.Properties['Enabled'] -and $null -ne $trigger.Enabled){$triggerEnabled=[bool]$trigger.Enabled}
        $intervalSeconds=$null
        $durationSeconds=$null
        if($null -ne $trigger.Repetition){
            $intervalSeconds=ConvertFrom-ServiceSupervisionIsoDurationSeconds -Text ([string]$trigger.Repetition.Interval)
            $durationSeconds=ConvertFrom-ServiceSupervisionIsoDurationSeconds -Text ([string]$trigger.Repetition.Duration)
        }
        $triggers+=[pscustomobject]@{
            Kind=$kind
            Enabled=$triggerEnabled
            RepetitionIntervalSeconds=$intervalSeconds
            RepetitionDurationSeconds=$durationSeconds
        }
    }
    $settingsEnabled=$true
    $multipleInstances=''
    $startWhenAvailable=$false
    $allowStartIfOnBatteries=$false
    $dontStopIfGoingOnBatteries=$false
    $executionTimeLimitSeconds=$null
    $priority=$null
    if($null -ne $task.Settings){
        if($null -ne $task.Settings.PSObject.Properties['Enabled'] -and $null -ne $task.Settings.Enabled){$settingsEnabled=[bool]$task.Settings.Enabled}
        $multipleInstances=[string]$task.Settings.MultipleInstances
        $startWhenAvailable=[bool]$task.Settings.StartWhenAvailable
        $allowStartIfOnBatteries=[bool]$task.Settings.AllowStartIfOnBatteries
        $dontStopIfGoingOnBatteries=[bool]$task.Settings.DontStopIfGoingOnBatteries
        if($null -ne $task.Settings.PSObject.Properties['ExecutionTimeLimit'] -and $null -ne $task.Settings.ExecutionTimeLimit){
            $limitRaw=$task.Settings.ExecutionTimeLimit
            if($limitRaw -is [TimeSpan]){$executionTimeLimitSeconds=[int64]$limitRaw.TotalSeconds}
            else{$executionTimeLimitSeconds=ConvertFrom-ServiceSupervisionIsoDurationSeconds -Text ([string]$limitRaw)}
        }
        if($null -ne $task.Settings.PSObject.Properties['Priority'] -and $null -ne $task.Settings.Priority){
            $priorityValue=0
            if([int]::TryParse([string]$task.Settings.Priority,[ref]$priorityValue)){$priority=$priorityValue}
        }
    }
    $settings=[pscustomobject]@{
        Enabled=$settingsEnabled
        MultipleInstances=$multipleInstances
        StartWhenAvailable=$startWhenAvailable
        AllowStartIfOnBatteries=$allowStartIfOnBatteries
        DontStopIfGoingOnBatteries=$dontStopIfGoingOnBatteries
        ExecutionTimeLimitSeconds=$executionTimeLimitSeconds
        Priority=$priority
    }
    $state=[string]$task.State
    $enabled=($settingsEnabled -and $state -ne 'Disabled')
    $execute=''
    $arguments=''
    $workingDirectory=''
    if($actions.Count -gt 0){
        $execute=[string](Get-RecoveryField $actions[0] 'Execute')
        $arguments=[string](Get-RecoveryField $actions[0] 'Arguments')
        $workingDirectory=[string](Get-RecoveryField $actions[0] 'WorkingDirectory')
    }
    return [pscustomobject]@{
        TaskName=[string]$task.TaskName
        Actions=@($actions)
        Principal=$principal
        Triggers=@($triggers)
        Settings=$settings
        State=$state
        Enabled=$enabled
        Execute=$execute
        Arguments=$arguments
        WorkingDirectory=$workingDirectory
        UserId=$principalUserId
    }
}

function Register-ServiceSupervisionNativeTask {
    param($Definition)
    $action=New-ScheduledTaskAction -Execute $Definition.Executable -Argument $Definition.Arguments -WorkingDirectory $Definition.WorkingDirectory
    $startAt=(Get-Date).AddMinutes(1)
    $trigger=New-ScheduledTaskTrigger -Once -At $startAt -RepetitionInterval (New-TimeSpan -Seconds $Definition.ExpectedTrigger.RepetitionIntervalSeconds) -RepetitionDuration (New-TimeSpan -Days $Definition.RepetitionDurationDays)
    $principal=New-ScheduledTaskPrincipal -UserId $Definition.Principal.UserId -LogonType Interactive -RunLevel Limited
    $settings=New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Seconds ([int]$Definition.ExecutionTimeLimitSeconds)) -Priority ([int]$Definition.Priority)
    Register-ScheduledTask -TaskName $Definition.TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Description $Definition.Description -Force | Out-Null
    Enable-ScheduledTask -TaskName $Definition.TaskName -ErrorAction Stop | Out-Null
}

function Unregister-ServiceSupervisionNativeTask {
    param([Parameter(Mandatory=$true)][string]$Name)
    Unregister-ScheduledTask -TaskName $Name -Confirm:$false
}

function Test-ServiceSupervisionScriptSupportsScheduled {
    param([Parameter(Mandatory=$true)][string]$ScriptPath,[hashtable]$Adapters=@{})
    $read=Get-RecoveryAdapter $Adapters 'ReadSupervisorScript' {
        param($path)
        if(-not (Test-Path -LiteralPath $path -PathType Leaf)){return $null}
        try{return [IO.File]::ReadAllText($path)}catch{return $null}
    }
    $text=$null
    try{$text=& $read $ScriptPath}catch{$text=$null}
    if([string]::IsNullOrEmpty([string]$text)){return $false}
    return ([string]$text -match '(?m)\[switch\]\s*\$Scheduled\b')
}

function Test-ServiceSupervisionScriptSupportsManualStop {
    param([Parameter(Mandatory=$true)][string]$ScriptPath,[hashtable]$Adapters=@{})
    $read=Get-RecoveryAdapter $Adapters 'ReadSupervisorScript' {
        param($path)
        if(-not (Test-Path -LiteralPath $path -PathType Leaf)){return $null}
        try{return [IO.File]::ReadAllText($path)}catch{return $null}
    }
    $text=$null
    try{$text=& $read $ScriptPath}catch{$text=$null}
    if([string]::IsNullOrEmpty([string]$text)){return $false}
    return ([string]$text -match 'service-supervision\.stopped')
}

function Get-ServiceSupervisionTaskDefinition {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$UserId=$null,
        [int]$IntervalMinutes=5,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($DeploymentRoot)){throw 'DeploymentRoot is required'}
    if([string]::IsNullOrWhiteSpace($TaskName)){throw 'TaskName is required'}
    if($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 1440){throw 'IntervalMinutes must be between 1 and 1440'}
    Assert-ServiceSupervisionCycleSettings -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
    $deployment=Assert-ServiceSupervisionDeployment -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $root=$deployment.DeploymentRoot
    $config=$deployment.Configuration
    if(-not (Test-ServiceSupervisionScriptSupportsScheduled -ScriptPath $config.ScriptPath -Adapters $Adapters)){
        throw "Deployment supervisor does not support -Scheduled (older snapshot): $($config.ScriptPath). Uninstall the periodic supervision task with the new snapshot before rolling back to this snapshot."
    }
    if(-not (Test-ServiceSupervisionScriptSupportsManualStop -ScriptPath $config.ScriptPath -Adapters $Adapters)){
        throw "Deployment supervisor does not support the manual-stop marker (older snapshot): $($config.ScriptPath). Uninstall the periodic supervision task with the new snapshot before rolling back to this snapshot."
    }
    if([string]::IsNullOrWhiteSpace($UserId)){$UserId=Get-ServiceSupervisionCurrentUserId -Adapters $Adapters}
    if([string]::IsNullOrWhiteSpace($UserId)){throw 'UserId is required'}
    $triggerDays=3650
    $scriptPath=$config.ScriptPath
    $executionTimeLimitSeconds=600
    $priority=8
    $headlessHost=Get-ServiceSupervisionHeadlessHostPath
    $pwshArguments='-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+$scriptPath+'" -DeploymentRoot "'+$root+'" -Run -IntervalMinutes '+$IntervalMinutes+' -WaitForVolumeSeconds '+$WaitForVolumeSeconds+' -CooldownSeconds '+$CooldownSeconds+' -MaxCooldownSeconds '+$MaxCooldownSeconds+' -StartupLockTimeoutMilliseconds '+$StartupLockTimeoutMilliseconds+' -ProbationSeconds '+$ProbationSeconds+' -Scheduled'
    $arguments='--headless "'+$config.PowerShellPath+'" '+$pwshArguments
    $principal=[pscustomobject]@{ UserId=$UserId; LogonType='Interactive'; RunLevel='Limited' }
    $settings=[pscustomobject]@{
        Enabled=$true
        MultipleInstances='IgnoreNew'
        StartWhenAvailable=$true
        AllowStartIfOnBatteries=$true
        DontStopIfGoingOnBatteries=$true
        ExecutionTimeLimitSeconds=$executionTimeLimitSeconds
        Priority=$priority
    }
    $expectedTrigger=[pscustomobject]@{
        Kind='Once'
        Enabled=$true
        RepetitionIntervalSeconds=([int64]$IntervalMinutes*60)
        RepetitionDurationSeconds=([int64]$triggerDays*86400)
    }
    return [pscustomobject]@{
        TaskName=$TaskName
        DeploymentRoot=$root
        DeploymentManifestFile=$config.DeploymentManifestFile
        UserId=$UserId
        Executable=$headlessHost
        Arguments=$arguments
        WorkingDirectory=$root
        ScriptPath=$scriptPath
        PowerShellPath=$config.PowerShellPath
        IntervalMinutes=$IntervalMinutes
        WaitForVolumeSeconds=$WaitForVolumeSeconds
        CooldownSeconds=$CooldownSeconds
        MaxCooldownSeconds=$MaxCooldownSeconds
        StartupLockTimeoutMilliseconds=$StartupLockTimeoutMilliseconds
        ProbationSeconds=$ProbationSeconds
        ExecutionTimeLimitSeconds=$executionTimeLimitSeconds
        Priority=$priority
        Trigger='Once'
        RepetitionIntervalMinutes=$IntervalMinutes
        RepetitionIntervalSeconds=([int64]$IntervalMinutes*60)
        RepetitionDurationDays=$triggerDays
        RepetitionDurationSeconds=([int64]$triggerDays*86400)
        ExpectedTrigger=$expectedTrigger
        Principal=$principal
        Settings=$settings
        RunLevel='Limited'
        MultipleInstances='IgnoreNew'
        Description='Media Manager opt-in periodic supervision of the managed API and worker only (windowless headless host, below-normal priority, 10-minute limit, verified deployment manifest and ExtHDD; locks, cooldown, probation and durable pause).'
    }
}

function Get-ServiceSupervisionInvokedScriptPath {
    param([AllowNull()][AllowEmptyString()][string]$Arguments)
    if([string]::IsNullOrWhiteSpace($Arguments)){return $null}
    $tokens=@(Get-RecoveryCommandLineTokens -Text $Arguments)
    $fileIndex=-1
    for($index=0;$index -lt $tokens.Count;$index++){
        $token=[string]$tokens[$index]
        if($token -ieq '-Command' -or $token -ieq '-EncodedCommand' -or $token -ieq '-c'){return $null}
        if($token -ieq '-File'){
            if($fileIndex -ge 0){return $null}
            $fileIndex=$index
        }
    }
    if($fileIndex -lt 0 -or ($fileIndex+1) -ge $tokens.Count){return $null}
    return [string]$tokens[$fileIndex+1]
}

function Test-ServiceSupervisionTaskScriptOwned {
    param(
        [AllowNull()][AllowEmptyString()][string]$ScriptPath,
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot
    )
    if([string]::IsNullOrWhiteSpace($ScriptPath)){return $false}
    $resourceRoot=$null
    try{$resourceRoot=Get-ServiceSupervisionResourceRoot -DeploymentRoot $DeploymentRoot}catch{
        $canonical=Get-RecoveryCanonicalPathOrFull $DeploymentRoot
        $parent=[IO.Path]::GetDirectoryName($canonical)
        if(-not [string]::IsNullOrEmpty($parent) -and [IO.Path]::GetFileName($parent) -ieq '.data'){$resourceRoot=[IO.Path]::GetDirectoryName($parent)}else{$resourceRoot=$canonical}
    }
    $expectedRootScript=Join-Path (Join-Path $resourceRoot 'scripts') 'service-supervisor.ps1'
    if(Test-RecoveryPathEqual $ScriptPath $expectedRootScript){return $true}
    $canonical=Get-RecoveryCanonicalPathOrFull $ScriptPath
    $rootPrefix=$resourceRoot.TrimEnd([char[]]@('\','/'))+[IO.Path]::DirectorySeparatorChar
    if(-not $canonical.StartsWith($rootPrefix,[StringComparison]::OrdinalIgnoreCase)){return $false}
    $relative=$canonical.Substring($rootPrefix.Length).Replace('\','/')
    $segments=$relative.Split('/')
    if($segments.Length -ne 4){return $false}
    if($segments[0] -ine '.data'){return $false}
    if($segments[1] -notmatch '^deploy-'){return $false}
    if($segments[2] -ine 'scripts'){return $false}
    return ($segments[3] -ieq 'service-supervisor.ps1')
}

function Test-ServiceSupervisionTaskActionOwned {
    param(
        [AllowNull()][AllowEmptyString()][string]$Execute,
        [AllowNull()][AllowEmptyString()][string]$Arguments,
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)][string]$PowerShellPath
    )
    if([string]::IsNullOrWhiteSpace($Execute) -or [string]::IsNullOrWhiteSpace($Arguments)){return $false}
    $headlessHost=Get-ServiceSupervisionHeadlessHostPath
    if(Test-RecoveryPathEqual $Execute $headlessHost){
        $tokens=@(ConvertFrom-ServiceSupervisionCommandLine -Text $Arguments)
        if($tokens.Count -lt 3){return $false}
        if([string]$tokens[0] -ine '--headless'){return $false}
        if(-not (Test-RecoveryPathEqual ([string]$tokens[1]) $PowerShellPath)){return $false}
    }elseif(-not (Test-RecoveryPathEqual $Execute $PowerShellPath)){
        return $false
    }
    $invoked=Get-ServiceSupervisionInvokedScriptPath -Arguments $Arguments
    if($null -eq $invoked){return $false}
    return (Test-ServiceSupervisionTaskScriptOwned -ScriptPath $invoked -DeploymentRoot $DeploymentRoot)
}

function Test-ServiceSupervisionTaskOwned {
    param(
        $Existing,
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$ExpectedUserId=$null,
        [hashtable]$Adapters=@{}
    )
    if($null -eq $Existing){return $false}
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $actions=@(Get-ServiceSupervisionTaskActionList -Task $Existing)
    if($actions.Count -ne 1){return $false}
    $action=$actions[0]
    $execute=[string](Get-RecoveryField $action 'Execute')
    $arguments=[string](Get-RecoveryField $action 'Arguments')
    if(-not (Test-ServiceSupervisionTaskActionOwned -Execute $execute -Arguments $arguments -DeploymentRoot $DeploymentRoot -PowerShellPath $config.PowerShellPath)){return $false}
    $principal=Get-RecoveryField $Existing 'Principal'
    if($null -eq $principal){return $false}
    $userId=$ExpectedUserId
    if([string]::IsNullOrWhiteSpace($userId)){$userId=Get-ServiceSupervisionCurrentUserId -Adapters $Adapters}
    if([string]::IsNullOrWhiteSpace($userId)){return $false}
    if(-not (Test-RecoveryUserIdEqual ([string](Get-RecoveryField $principal 'UserId')) $userId)){return $false}
    if(-not [string]::Equals([string](Get-RecoveryField $principal 'LogonType'),'Interactive',[StringComparison]::OrdinalIgnoreCase)){return $false}
    if(-not [string]::Equals([string](Get-RecoveryField $principal 'RunLevel'),'Limited',[StringComparison]::OrdinalIgnoreCase)){return $false}
    return $true
}

function Test-ServiceSupervisionTaskMatch {
    param($Existing,$Definition)
    if($null -eq $Existing -or $null -eq $Definition){return $false}
    $actions=@(Get-ServiceSupervisionTaskActionList -Task $Existing)
    if($actions.Count -ne 1){return $false}
    $action=$actions[0]
    if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $action 'Execute')) ([string]$Definition.Executable))){return $false}
    if(-not [string]::Equals([string](Get-RecoveryField $action 'Arguments'),[string]$Definition.Arguments,[StringComparison]::OrdinalIgnoreCase)){return $false}
    if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $action 'WorkingDirectory')) ([string]$Definition.WorkingDirectory))){return $false}
    $principal=Get-RecoveryField $Existing 'Principal'
    if($null -eq $principal){return $false}
    if(-not (Test-RecoveryUserIdEqual ([string](Get-RecoveryField $principal 'UserId')) ([string]$Definition.Principal.UserId))){return $false}
    if(-not [string]::Equals([string](Get-RecoveryField $principal 'LogonType'),'Interactive',[StringComparison]::OrdinalIgnoreCase)){return $false}
    if(-not [string]::Equals([string](Get-RecoveryField $principal 'RunLevel'),'Limited',[StringComparison]::OrdinalIgnoreCase)){return $false}
    if((Get-RecoveryField $Existing 'Enabled') -ne $true){return $false}
    if([string](Get-RecoveryField $Existing 'State') -ieq 'Disabled'){return $false}
    $triggersRaw=Get-RecoveryField $Existing 'Triggers'
    $triggers=@($triggersRaw | Where-Object { $null -ne $_ })
    if($triggers.Count -ne 1){return $false}
    $trigger=$triggers[0]
    if([string](Get-RecoveryField $trigger 'Kind') -ine 'Once'){return $false}
    if((Get-RecoveryField $trigger 'Enabled') -ne $true){return $false}
    $intervalRaw=Get-RecoveryField $trigger 'RepetitionIntervalSeconds'
    $durationRaw=Get-RecoveryField $trigger 'RepetitionDurationSeconds'
    if($null -eq $intervalRaw -or $null -eq $durationRaw){return $false}
    if([int64]$intervalRaw -ne [int64]$Definition.ExpectedTrigger.RepetitionIntervalSeconds){return $false}
    if([int64]$durationRaw -ne [int64]$Definition.ExpectedTrigger.RepetitionDurationSeconds){return $false}
    $settings=Get-RecoveryField $Existing 'Settings'
    if($null -eq $settings){return $false}
    if((Get-RecoveryField $settings 'Enabled') -ne $true){return $false}
    if([string](Get-RecoveryField $settings 'MultipleInstances') -ine 'IgnoreNew'){return $false}
    if((Get-RecoveryField $settings 'StartWhenAvailable') -ne $true){return $false}
    if((Get-RecoveryField $settings 'AllowStartIfOnBatteries') -ne $true){return $false}
    if((Get-RecoveryField $settings 'DontStopIfGoingOnBatteries') -ne $true){return $false}
    $limitRaw=Get-RecoveryField $settings 'ExecutionTimeLimitSeconds'
    if($null -eq $limitRaw -or [int64]$limitRaw -ne [int64]$Definition.ExecutionTimeLimitSeconds){return $false}
    $priorityRaw=Get-RecoveryField $settings 'Priority'
    if($null -eq $priorityRaw -or [int]$priorityRaw -ne [int]$Definition.Priority){return $false}
    return $true
}

function Get-ServiceSupervisionPausedState {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $DeploymentRoot
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    return [bool](& $testPause $config.PauseFile)
}

function Test-ServiceSupervisionPaused {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    return (Get-ServiceSupervisionPausedState -DeploymentRoot $root -Adapters $Adapters)
}

function Set-ServiceSupervisionPause {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$Reason='',
        [hashtable]$Adapters=@{},
        [int]$LockTimeoutMilliseconds=30000
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $lock=& $enterLock 'ServiceSupervision' $LockTimeoutMilliseconds
    if($null -eq $lock){throw 'Service supervision is busy; pause was not recorded'}
    try{
        $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
        if(& $testPause $config.PauseFile){
            return [pscustomobject]@{ Status='AlreadyPaused'; Paused=$true; PauseFile=$config.PauseFile }
        }
        $ensureRuntime=Get-ServiceSupervisionEnsureRuntimeAdapter -Adapters $Adapters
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
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{},
        [int]$LockTimeoutMilliseconds=30000
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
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
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [hashtable]$Adapters=@{}
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $existing=& $getTask $TaskName
    $paused=Get-ServiceSupervisionPausedState -DeploymentRoot $root -Adapters $Adapters
    if($null -eq $existing){
        return [pscustomobject]@{
            Exists=$false
            Owned=$false
            TaskName=$TaskName
            DeploymentRoot=$root
            Execute=$null
            Arguments=$null
            WorkingDirectory=$null
            UserId=$null
            State=$null
            Paused=$paused
            PauseFile=$config.PauseFile
        }
    }
    $actions=@(Get-ServiceSupervisionTaskActionList -Task $existing)
    $execute=[string](Get-RecoveryField $existing 'Execute')
    $arguments=[string](Get-RecoveryField $existing 'Arguments')
    $workingDirectory=[string](Get-RecoveryField $existing 'WorkingDirectory')
    if($actions.Count -gt 0){
        $execute=[string](Get-RecoveryField $actions[0] 'Execute')
        $arguments=[string](Get-RecoveryField $actions[0] 'Arguments')
        $workingDirectory=[string](Get-RecoveryField $actions[0] 'WorkingDirectory')
    }
    $principal=Get-RecoveryField $existing 'Principal'
    $userId=[string](Get-RecoveryField $existing 'UserId')
    if($null -ne $principal -and [string]::IsNullOrWhiteSpace($userId)){$userId=[string](Get-RecoveryField $principal 'UserId')}
    return [pscustomobject]@{
        Exists=$true
        Owned=(Test-ServiceSupervisionTaskOwned -Existing $existing -DeploymentRoot $root -Adapters $Adapters)
        TaskName=$TaskName
        DeploymentRoot=$root
        Execute=$execute
        Arguments=$arguments
        WorkingDirectory=$workingDirectory
        UserId=$userId
        State=[string](Get-RecoveryField $existing 'State')
        Paused=$paused
        PauseFile=$config.PauseFile
    }
}

function Register-ServiceSupervisionTask {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$UserId=$null,
        [int]$IntervalMinutes=5,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60,
        [hashtable]$Adapters=@{}
    )
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $register=Get-RecoveryAdapter $Adapters 'RegisterTask' { param($definition) Register-ServiceSupervisionNativeTask -Definition $definition }
    $definition=Get-ServiceSupervisionTaskDefinition -DeploymentRoot $DeploymentRoot -TaskName $TaskName -UserId $UserId -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds -Adapters $Adapters
    $existing=& $getTask $TaskName
    if($null -ne $existing){
        if(-not (Test-ServiceSupervisionTaskOwned -Existing $existing -DeploymentRoot $definition.DeploymentRoot -ExpectedUserId $definition.UserId -Adapters $Adapters)){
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
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [hashtable]$Adapters=@{}
    )
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $getTask=Get-RecoveryAdapter $Adapters 'GetTask' { param($name) Get-ServiceSupervisionNativeTask -Name $name }
    $unregister=Get-RecoveryAdapter $Adapters 'UnregisterTask' { param($name) Unregister-ServiceSupervisionNativeTask -Name $name }
    $existing=& $getTask $TaskName
    if($null -eq $existing){
        return [pscustomobject]@{ Status='Absent'; TaskName=$TaskName; Removed=$false }
    }
    if(-not (Test-ServiceSupervisionTaskOwned -Existing $existing -DeploymentRoot $root -Adapters $Adapters)){
        throw "Scheduled task $TaskName is not owned by this repository; preserving existing task"
    }
    & $unregister $TaskName
    return [pscustomobject]@{ Status='Removed'; TaskName=$TaskName; Removed=$true }
}

function ConvertTo-ServiceSupervisionBoundedReason {
    param([AllowNull()][AllowEmptyString()][string]$Reason,[int]$MaxLength=200)
    if([string]::IsNullOrWhiteSpace($Reason)){return 'unspecified'}
    $value=($Reason -replace '[\r\n\t]+',' ').Trim()
    if($value.Length -gt $MaxLength){$value=$value.Substring(0,$MaxLength)}
    if([string]::IsNullOrWhiteSpace($value)){return 'unspecified'}
    return $value
}

function New-ServiceSupervisionServiceStateEntry {
    return @{ failures=0; nextAttemptEpochSeconds=[int64]0; probation=$null; outage=$null; lastRecovery=$null }
}

function Get-ServiceSupervisionServiceState {
    param($State,[Parameter(Mandatory=$true)][string]$Name)
    if(-not $State.services.ContainsKey($Name)){$State.services[$Name]=New-ServiceSupervisionServiceStateEntry}
    return $State.services[$Name]
}

function Add-ServiceSupervisionStateEvent {
    param(
        $State,
        [Parameter(Mandatory=$true)][string]$Service,
        [Parameter(Mandatory=$true)][string]$Kind,
        [int64]$AtEpochSeconds=0,
        [AllowNull()][AllowEmptyString()][string]$Reason='',
        [int]$MaxEvents=20
    )
    if($null -eq $State.events){$State.events=@()}
    $event=[pscustomobject]@{
        service=[string]$Service
        kind=[string]$Kind
        atEpochSeconds=[int64]$AtEpochSeconds
        reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason $Reason)
    }
    $items=@($State.events)+@($event)
    if($items.Count -gt $MaxEvents){$items=@($items | Select-Object -Last $MaxEvents)}
    $State.events=$items
}

function Set-ServiceSupervisionOutage {
    param($State,$Entry,[Parameter(Mandatory=$true)][string]$Service,[int64]$NowSeconds,[AllowNull()][AllowEmptyString()][string]$Reason='')
    $bounded=ConvertTo-ServiceSupervisionBoundedReason -Reason $Reason
    if($null -eq $Entry.outage){
        $Entry.outage=[pscustomobject]@{ startedAtEpochSeconds=[int64]$NowSeconds; reason=$bounded }
        Add-ServiceSupervisionStateEvent -State $State -Service $Service -Kind 'outage' -AtEpochSeconds $NowSeconds -Reason $bounded
        return $true
    }
    if([string]$Entry.outage.reason -cne $bounded){
        $Entry.outage.reason=$bounded
        return $true
    }
    return $false
}

function Set-ServiceSupervisionRecovery {
    param($State,$Entry,[Parameter(Mandatory=$true)][string]$Service,[int64]$NowSeconds,[string]$RecoveryStatus='healthy')
    if($null -eq $Entry.outage){return $false}
    $duration=[int64]$NowSeconds-[int64]$Entry.outage.startedAtEpochSeconds
    if($duration -lt 0){$duration=[int64]0}
    $outageReason=[string]$Entry.outage.reason
    $reason=ConvertTo-ServiceSupervisionBoundedReason -Reason ($RecoveryStatus+' after outage: '+$outageReason)
    $Entry.outage=$null
    $Entry.lastRecovery=[pscustomobject]@{ atEpochSeconds=[int64]$NowSeconds; durationSeconds=$duration; reason=$reason }
    Add-ServiceSupervisionStateEvent -State $State -Service $Service -Kind 'recovery' -AtEpochSeconds $NowSeconds -Reason $reason
    return $true
}

function New-ServiceSupervisionState {
    return @{
        updatedAtEpochSeconds=[int64]0
        services=@{
            api=New-ServiceSupervisionServiceStateEntry
            worker=New-ServiceSupervisionServiceStateEntry
            'web-chat'=New-ServiceSupervisionServiceStateEntry
        }
        events=@()
    }
}

function ConvertFrom-ServiceSupervisionState {
    param([AllowNull()][AllowEmptyString()][string]$Json)
    $state=New-ServiceSupervisionState
    if([string]::IsNullOrWhiteSpace($Json)){return $state}
    $parsed=$null
    try{$parsed=ConvertFrom-Json -InputObject $Json -ErrorAction Stop}catch{return $state}
    if($null -eq $parsed){return $state}
    $schema=[string](Get-RecoveryField $parsed 'schema')
    if($schema -cne 'media-manager-service-supervision-v1' -and $schema -cne 'media-manager-service-supervision-v2' -and $schema -cne 'media-manager-service-supervision-v3'){return $state}
    $updatedRaw=Get-RecoveryField $parsed 'updatedAtEpochSeconds'
    if($null -ne $updatedRaw){
        try{$updated=[int64]$updatedRaw;if($updated -ge 0){$state.updatedAtEpochSeconds=$updated}}catch{}
    }
    $services=Get-RecoveryField $parsed 'services'
    if($null -ne $services){
        $names=@('api','worker','web-chat')
        foreach($property in $services.PSObject.Properties){
            if($names -notcontains [string]$property.Name){$names+=[string]$property.Name}
        }
        foreach($name in $names){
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
            $probation=$null
            $probationRaw=Get-RecoveryField $entry 'probation'
            if($null -ne $probationRaw){
                $probationPidRaw=Get-RecoveryField $probationRaw 'processId'
                $probationStartRaw=Get-RecoveryField $probationRaw 'startIdentity'
                $probationStart=''
                if($probationStartRaw -is [DateTime]){$probationStart=$probationStartRaw.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}
                elseif($null -ne $probationStartRaw){$probationStart=[string]$probationStartRaw}
                $probationStartedRaw=Get-RecoveryField $probationRaw 'startedAtEpochSeconds'
                if($null -ne $probationPidRaw -and -not [string]::IsNullOrWhiteSpace($probationStart) -and $null -ne $probationStartedRaw){
                    $probationPid=0
                    $probationStarted=[int64]-1
                    $pidParsed=[int]::TryParse([string]$probationPidRaw,[ref]$probationPid)
                    $startedParsed=[int64]::TryParse([string]$probationStartedRaw,[ref]$probationStarted)
                    if($pidParsed -and $probationPid -gt 0 -and $startedParsed -and $probationStarted -ge 0){
                        $probation=[pscustomobject]@{
                            processId=[int]$probationPid
                            startIdentity=[string]$probationStart
                            startedAtEpochSeconds=[int64]$probationStarted
                        }
                    }
                }
            }
            $outage=$null
            $outageRaw=Get-RecoveryField $entry 'outage'
            if($null -ne $outageRaw){
                $outageStartedRaw=Get-RecoveryField $outageRaw 'startedAtEpochSeconds'
                $outageReason=Get-RecoveryField $outageRaw 'reason'
                $outageStarted=[int64]-1
                if($null -ne $outageStartedRaw){
                    try{$outageStarted=[int64]$outageStartedRaw}catch{$outageStarted=-1}
                }
                if($outageStarted -ge 0){
                    $outage=[pscustomobject]@{ startedAtEpochSeconds=$outageStarted; reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$outageReason)) }
                }
            }
            $lastRecovery=$null
            $recoveryRaw=Get-RecoveryField $entry 'lastRecovery'
            if($null -ne $recoveryRaw){
                $recoveryAtRaw=Get-RecoveryField $recoveryRaw 'atEpochSeconds'
                $recoveryDurationRaw=Get-RecoveryField $recoveryRaw 'durationSeconds'
                $recoveryReason=Get-RecoveryField $recoveryRaw 'reason'
                $recoveryAt=[int64]-1
                $recoveryDuration=[int64]-1
                if($null -ne $recoveryAtRaw){try{$recoveryAt=[int64]$recoveryAtRaw}catch{$recoveryAt=-1}}
                if($null -ne $recoveryDurationRaw){try{$recoveryDuration=[int64]$recoveryDurationRaw}catch{$recoveryDuration=-1}}
                if($recoveryAt -ge 0 -and $recoveryDuration -ge 0){
                    $lastRecovery=[pscustomobject]@{ atEpochSeconds=$recoveryAt; durationSeconds=$recoveryDuration; reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$recoveryReason)) }
                }
            }
            $target=Get-ServiceSupervisionServiceState -State $state -Name $name
            $target.failures=$failures
            $target.nextAttemptEpochSeconds=$next
            $target.probation=$probation
            $target.outage=$outage
            $target.lastRecovery=$lastRecovery
        }
    }
    $eventsRaw=Get-RecoveryField $parsed 'events'
    if($null -ne $eventsRaw){
        foreach($event in @($eventsRaw | Where-Object { $null -ne $_ } | Select-Object -Last 20)){
            $service=[string](Get-RecoveryField $event 'service')
            $kind=[string](Get-RecoveryField $event 'kind')
            $atRaw=Get-RecoveryField $event 'atEpochSeconds'
            $reason=[string](Get-RecoveryField $event 'reason')
            if([string]::IsNullOrWhiteSpace($service) -or ($kind -cne 'outage' -and $kind -cne 'recovery') -or $null -eq $atRaw){continue}
            $at=[int64]-1
            try{$at=[int64]$atRaw}catch{$at=-1}
            if($at -lt 0){continue}
            Add-ServiceSupervisionStateEvent -State $state -Service $service -Kind $kind -AtEpochSeconds $at -Reason $reason
        }
    }
    return $state
}

function ConvertTo-ServiceSupervisionStateJson {
    param([Parameter(Mandatory=$true)]$State)
    $servicesOrdered=[ordered]@{}
    $orderedNames=@('api','worker','web-chat')
    foreach($name in @($State.services.Keys | Sort-Object)){
        if($orderedNames -notcontains [string]$name){$orderedNames+=[string]$name}
    }
    foreach($name in $orderedNames){
        $entry=$State.services[$name]
        if($null -eq $entry){continue}
        $probation=$null
        if($null -ne $entry.probation){
            $probation=[pscustomobject][ordered]@{
                processId=[int]$entry.probation.processId
                startIdentity=[string]$entry.probation.startIdentity
                startedAtEpochSeconds=[int64]$entry.probation.startedAtEpochSeconds
            }
        }
        $outage=$null
        if($null -ne $entry.outage){
            $outage=[pscustomobject][ordered]@{
                startedAtEpochSeconds=[int64]$entry.outage.startedAtEpochSeconds
                reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$entry.outage.reason))
            }
        }
        $lastRecovery=$null
        if($null -ne $entry.lastRecovery){
            $lastRecovery=[pscustomobject][ordered]@{
                atEpochSeconds=[int64]$entry.lastRecovery.atEpochSeconds
                durationSeconds=[int64]$entry.lastRecovery.durationSeconds
                reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$entry.lastRecovery.reason))
            }
        }
        $servicesOrdered[[string]$name]=[pscustomobject][ordered]@{
            failures=[int]$entry.failures
            nextAttemptEpochSeconds=[int64]$entry.nextAttemptEpochSeconds
            probation=$probation
            outage=$outage
            lastRecovery=$lastRecovery
        }
    }
    $eventEntries=@()
    foreach($event in @($State.events | Where-Object { $null -ne $_ } | Select-Object -Last 20)){
        $eventEntries+=[pscustomobject][ordered]@{
            service=[string](Get-RecoveryField $event 'service')
            kind=[string](Get-RecoveryField $event 'kind')
            atEpochSeconds=[int64](Get-RecoveryField $event 'atEpochSeconds')
            reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason ([string](Get-RecoveryField $event 'reason')))
        }
    }
    $document=[pscustomobject][ordered]@{
        schema='media-manager-service-supervision-v3'
        updatedAtEpochSeconds=[int64]$State.updatedAtEpochSeconds
        services=$servicesOrdered
        events=@($eventEntries)
    }
    return (ConvertTo-Json -InputObject $document -Depth 8 -Compress)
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

function Get-ServiceSupervisionNativeProcessStartIdentity {
    param([int]$ProcessId)
    try{$item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$ProcessId) -ErrorAction Stop}catch{return $null}
    if($null -eq $item -or $null -eq $item.CreationDate){return $null}
    $created=$item.CreationDate
    if($created -is [DateTime]){
        return $created.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)
    }
    return [string]$created
}

function Get-ServiceSupervisionProcessConflict {
    param(
        $Service,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [Parameter(Mandatory=$true)][scriptblock]$FindProcesses,
        [string]$DeploymentRoot='',
        [string]$StoppingDeploymentRoot='',
        [System.Collections.ArrayList]$Ignored=$null
    )
    $candidates=@(& $FindProcesses $ExpectedPath | Where-Object { $null -ne $_ })
    $conflict=Get-RecoveryDeploymentRoleConflict -Candidates $candidates -ExpectedPath $ExpectedPath -EntryPath ([string]$Service.EntryPath) -Role ([string]$Service.Role) -LaunchArguments ([string]$Service.LaunchArguments) -LegacyArguments ([string]$Service.LegacyArguments) -DeploymentRoot $DeploymentRoot -StoppingDeploymentRoot $StoppingDeploymentRoot -Ignored $Ignored
    if($null -eq $conflict){return $null}
    return [string]$conflict.Message
}

function Test-ServiceSupervisionProbationHealth {
    param(
        $Service,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        $Probation,
        [string]$ApiProbeUrl,
        [hashtable]$Adapters=@{}
    )
    if($null -eq $Probation){return [pscustomobject]@{ Healthy=$false; Detail='missing probation record' }}
    $launchArguments=[string]$Service.LaunchArguments
    $processMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $launchArguments }).GetNewClosure()
    $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
    $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-ServiceSupervisionNativeProcessStartIdentity}
    $current=& $getProcess ([int]$Probation.processId)
    if($null -eq $current -or -not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $ExpectedPath -RequiredTokens @($launchArguments) -Matcher $processMatcher)){
        return [pscustomobject]@{ Healthy=$false; Detail=("process "+[int]$Probation.processId+" exited or changed identity") }
    }
    $storedStart=[string]$Probation.startIdentity
    $actualStart=[string](& $getStartIdentity ([int]$Probation.processId))
    if([string]::IsNullOrWhiteSpace($storedStart) -or [string]::IsNullOrWhiteSpace($actualStart) -or $actualStart -cne $storedStart){
        return [pscustomobject]@{ Healthy=$false; Detail=("process "+[int]$Probation.processId+" start identity changed") }
    }
    if($Service.UseProbe){
        $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
        $testApi=Get-RecoveryAdapter $Adapters 'TestApi' {
            param($url)
            return (Test-RecoveryHttpStatus -Url $url -AllowedStatusCodes @(200,401) -TimeoutSeconds 3)
        }
        $probeUrl=$ApiProbeUrl
        $serviceProbe=Get-RecoveryField $Service 'ProbeUrl'
        if(-not [string]::IsNullOrWhiteSpace([string]$serviceProbe)){$probeUrl=[string]$serviceProbe}
        $allowedAddresses=@('127.0.0.1','::1')
        $serviceAllowed=Get-RecoveryField $Service 'AllowedListenerAddresses'
        if($null -ne $serviceAllowed){$allowedAddresses=@($serviceAllowed | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_ })}
        $probe=({ param() & $testApi $probeUrl }).GetNewClosure()
        $readiness=Test-RecoveryServiceReadiness -ExpectedProcessId ([int]$Probation.processId) -ExpectedPath $ExpectedPath -RequiredTokens @($launchArguments) -Port ([int]$Service.Port) -Probe $probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $true -AllowedListenerAddresses $allowedAddresses -Matcher $processMatcher
        if($readiness.Status -ne 'Ready'){
            $detail=[string]$readiness.Detail
            if([string]::IsNullOrWhiteSpace($detail)){$detail=[string]$readiness.Status}
            return [pscustomobject]@{ Healthy=$false; Detail=('health check failed: '+$detail) }
        }
    }
    return [pscustomobject]@{ Healthy=$true; Detail=$null }
}

function Get-ServiceSupervisionFileSha256Hex {
    param([Parameter(Mandatory=$true)][string]$Path)
    $sha=[Security.Cryptography.SHA256]::Create()
    try{
        $bytes=[IO.File]::ReadAllBytes($Path)
        $digest=$sha.ComputeHash($bytes)
    }finally{$sha.Dispose()}
    return (([BitConverter]::ToString($digest)).Replace('-','').ToLowerInvariant())
}

function Get-ServiceSupervisionFastProcessStartTicks {
    param([int]$ProcessId)
    try{
        $process=[Diagnostics.Process]::GetProcessById([int]$ProcessId)
        return [string]$process.StartTime.ToUniversalTime().Ticks
    }catch{return $null}
}

function Test-ServiceSupervisionFastVolume {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    try{
        $stateFile=Join-Path (Join-Path $DeploymentRoot '.runtime') 'volume.json'
        if(-not (Test-Path -LiteralPath $stateFile -PathType Leaf)){return $false}
        $expected=Get-Content -Raw -LiteralPath $stateFile | ConvertFrom-Json
        if($null -eq $expected -or [string]::IsNullOrWhiteSpace([string]$expected.marker)){return $false}
        $markerPath='D:\MediaManager\.volume'
        if(-not (Test-Path -LiteralPath $markerPath -PathType Leaf)){return $false}
        $item=Get-Item -LiteralPath $markerPath -Force -ErrorAction Stop
        if($null -eq $item -or $item.PSIsContainer -or (Test-ServiceSupervisionReparseItem $item) -or -not [string]::IsNullOrEmpty((Get-ServiceSupervisionItemLinkType $item))){return $false}
        $marker=[IO.File]::ReadAllText($markerPath)
        return [string]::Equals($marker,[string]$expected.marker,[StringComparison]::Ordinal)
    }catch{return $false}
}

function Get-ServiceSupervisionDependencyEndpoint {
    param([Parameter(Mandatory=$true)][string]$Name)
    switch($Name){
        'postgres' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432); Probe='postgres' } }
        'redis' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'REDIS_PORT' -Default 16379); Probe='redis' } }
        'flaresolverr' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'FLARE_PORT' -Default 8191); Probe='flaresolverr' } }
        'prowlarr' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'PROWLARR_PORT' -Default 9696); Probe='prowlarr' } }
        'komga' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'KOMGA_PORT' -Default 25601); Probe='komga' } }
        'qbittorrent' { return [pscustomobject]@{ Addresses=@('127.0.0.1','::1'); Port=[int](Get-RecoveryRehearsalPort -Name 'QBIT_PORT' -Default 8081); Probe='qbittorrent' } }
        'komga-relay' { return [pscustomobject]@{ Addresses=@('192.168.1.108'); Port=25601; Probe='komga-relay' } }
        default { return $null }
    }
}

function Invoke-ServiceSupervisionBoundedCapture {
    param(
        [Parameter(Mandatory=$true)][string]$FilePath,
        [AllowNull()][AllowEmptyString()][string]$Arguments='',
        [int]$TimeoutMilliseconds=4000,
        [hashtable]$Environment=@{}
    )
    try{
        if(-not (Test-Path -LiteralPath $FilePath -PathType Leaf)){return [pscustomobject]@{ Ok=$false; ExitCode=-1; TimedOut=$false; Output='' }}
        $psi=New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName=$FilePath
        $psi.Arguments=[string]$Arguments
        $psi.UseShellExecute=$false
        $psi.CreateNoWindow=$true
        $psi.RedirectStandardOutput=$true
        $psi.RedirectStandardError=$true
        foreach($key in $Environment.Keys){$psi.EnvironmentVariables[[string]$key]=[string]$Environment[$key]}
        $process=New-Object System.Diagnostics.Process
        $process.StartInfo=$psi
        if(-not $process.Start()){return [pscustomobject]@{ Ok=$false; ExitCode=-1; TimedOut=$false; Output='' }}
        $outTask=$process.StandardOutput.ReadToEndAsync()
        $errTask=$process.StandardError.ReadToEndAsync()
        if(-not $process.WaitForExit($TimeoutMilliseconds)){
            try{$process.Kill()}catch{}
            try{[void]$process.WaitForExit(1000)}catch{}
            return [pscustomobject]@{ Ok=$false; ExitCode=-1; TimedOut=$true; Output='' }
        }
        $output=''
        try{$output=[string]$outTask.GetAwaiter().GetResult()}catch{}
        return [pscustomobject]@{ Ok=($process.ExitCode -eq 0); ExitCode=[int]$process.ExitCode; TimedOut=$false; Output=$output.Trim() }
    }catch{return [pscustomobject]@{ Ok=$false; ExitCode=-1; TimedOut=$false; Output='' }}
}

function Invoke-ServiceSupervisionHttpRequest {
    param(
        [string]$Method='GET',
        [Parameter(Mandatory=$true)][string]$Url,
        [hashtable]$Headers=@{},
        [AllowNull()][AllowEmptyString()][string]$Body='',
        [string]$ContentType='application/json',
        [int]$TimeoutSeconds=2,
        [bool]$UseCookies=$false
    )
    try{
        Add-Type -AssemblyName System.Net.Http -ErrorAction SilentlyContinue
        $handler=New-Object System.Net.Http.HttpClientHandler
        $handler.UseProxy=$false
        $handler.UseCookies=$UseCookies
        $client=New-Object System.Net.Http.HttpClient -ArgumentList $handler
        try{
            $client.Timeout=[TimeSpan]::FromSeconds([Math]::Max(1,$TimeoutSeconds))
            $httpMethod=[System.Net.Http.HttpMethod]::Get
            if($Method -ieq 'POST'){$httpMethod=[System.Net.Http.HttpMethod]::Post}
            $request=New-Object System.Net.Http.HttpRequestMessage -ArgumentList $httpMethod, $Url
            try{
                foreach($key in $Headers.Keys){[void]$request.Headers.TryAddWithoutValidation([string]$key,[string]$Headers[$key])}
                if($Method -ieq 'POST'){
                    $content=New-Object System.Net.Http.StringContent -ArgumentList @([string]$Body,[System.Text.Encoding]::UTF8,[string]$ContentType)
                    $request.Content=$content
                }
                $response=$client.SendAsync($request).GetAwaiter().GetResult()
                try{
                    $text=$response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
                    return [pscustomobject]@{ Ok=$true; StatusCode=[int]$response.StatusCode; Body=[string]$text; TimedOut=$false }
                }finally{$response.Dispose()}
            }finally{$request.Dispose()}
        }finally{$client.Dispose(); $handler.Dispose()}
    }catch{return [pscustomobject]@{ Ok=$false; StatusCode=0; Body=''; TimedOut=$false }}
}

function Test-ServiceSupervisionFastDependencyProbe {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)]$Config,
        [hashtable]$Adapters=@{}
    )
    try{
        $root=[string]$Config.DeploymentRoot
        switch($Name){
            'postgres' {
                $psql=Join-Path (Join-Path (Join-Path $root '.tools\pgsql') 'bin') 'psql.exe'
                $password=Get-RecoveryDotEnvValue -Path (Join-Path $root '.env') -Name 'PGPASSWORD'
                if([string]::IsNullOrEmpty($password)){return $false}
                $port=Get-RecoveryRehearsalPort -Name 'PG_PORT' -Default 15432
                $result=Invoke-ServiceSupervisionBoundedCapture -FilePath $psql -Arguments ("-h 127.0.0.1 -p $port -U manager -d postgres -w -tAc `"SELECT 1`"") -TimeoutMilliseconds 4000 -Environment @{ PGPASSWORD=$password; PGCONNECT_TIMEOUT='3'; PGOPTIONS='-c statement_timeout=3000' }
                return ([bool]$result.Ok -and ([string]$result.Output).Trim() -eq '1')
            }
            'redis' {
                $cli=Join-Path (Join-Path (Join-Path $root '.tools\redis') 'Memurai') 'memurai-cli.exe'
                $password=Get-RecoveryDotEnvValue -Path (Join-Path $root '.env') -Name 'REDIS_PASSWORD'
                if([string]::IsNullOrEmpty($password)){return $false}
                $port=Get-RecoveryRehearsalPort -Name 'REDIS_PORT' -Default 16379
                $result=Invoke-ServiceSupervisionBoundedCapture -FilePath $cli -Arguments ("-p $port ping") -TimeoutMilliseconds 3000 -Environment @{ REDISCLI_AUTH=$password }
                return ([bool]$result.Ok -and ([string]$result.Output).Trim() -eq 'PONG')
            }
            'flaresolverr' {
                $port=Get-RecoveryRehearsalPort -Name 'FLARE_PORT' -Default 8191
                $result=Invoke-ServiceSupervisionHttpRequest -Method 'POST' -Url "http://127.0.0.1:$port/v1" -Body '{"cmd":"sessions.list"}' -ContentType 'application/json' -TimeoutSeconds 2
                if(-not $result.Ok -or $result.StatusCode -ne 200){return $false}
                try{$parsed=ConvertFrom-Json -InputObject $result.Body -ErrorAction Stop; return ([string]$parsed.status -eq 'ok')}catch{return $false}
            }
            'prowlarr' {
                $configPath=Join-Path (Join-Path $root '.runtime') 'indexer\config.xml'
                if(-not (Test-Path -LiteralPath $configPath -PathType Leaf)){return $false}
                try{$xml=([xml](Get-Content -Raw -LiteralPath $configPath)).Config}catch{return $false}
                $port=Get-RecoveryRehearsalPort -Name 'PROWLARR_PORT' -Default 9696
                $result=Invoke-ServiceSupervisionHttpRequest -Method 'GET' -Url "http://127.0.0.1:$port/api/v1/system/status" -Headers @{'X-Api-Key'=[string]$xml.ApiKey} -TimeoutSeconds 2
                if(-not $result.Ok -or $result.StatusCode -ne 200){return $false}
                try{
                    $parsed=ConvertFrom-Json -InputObject $result.Body -ErrorAction Stop
                    if([string]::IsNullOrWhiteSpace([string]$parsed.version)){return $false}
                    return ([string]$parsed.appData -match '[\\/]\.runtime[\\/]indexer$')
                }catch{return $false}
            }
            'komga' {
                $port=Get-RecoveryRehearsalPort -Name 'KOMGA_PORT' -Default 25601
                $result=Invoke-ServiceSupervisionHttpRequest -Method 'GET' -Url "http://127.0.0.1:$port/api/v1/claim" -TimeoutSeconds 2
                return ([bool]$result.Ok -and $result.StatusCode -eq 200)
            }
            'qbittorrent' {
                $passwordFile=Join-Path (Join-Path (Join-Path $root '.runtime') 'qbittorrent') 'password'
                if(-not (Test-Path -LiteralPath $passwordFile -PathType Leaf)){return $false}
                $password=(Get-Content -Raw -LiteralPath $passwordFile).Trim()
                if([string]::IsNullOrEmpty($password)){return $false}
                $port=Get-RecoveryRehearsalPort -Name 'QBIT_PORT' -Default 8081
                $origin="http://127.0.0.1:$port"
                $result=Invoke-ServiceSupervisionHttpRequest -Method 'POST' -Url "$origin/api/v2/auth/login" -Headers @{Origin=$origin;Referer="$origin/"} -Body ("username=media-manager&password="+[Uri]::EscapeDataString($password)) -ContentType 'application/x-www-form-urlencoded' -TimeoutSeconds 2 -UseCookies $true
                return ([bool]$result.Ok -and $result.StatusCode -eq 200 -and ([string]$result.Body).Trim() -eq 'Ok.')
            }
            'komga-relay' { return $true }
            default { return $false }
        }
    }catch{return $false}
}

function Get-ServiceSupervisionJellyfinAllowedAddresses {
    param([Parameter(Mandatory=$true)][string]$DeploymentRoot)
    if(-not (Get-Command Get-JellyfinLanAddress -ErrorAction SilentlyContinue)){return @('127.0.0.1')}
    $lanAddress=Get-JellyfinLanAddress -RepositoryRoot $DeploymentRoot -EnvironmentValue $env:JELLYFIN_LAN_ADDRESS
    return @(Get-JellyfinAllowedAddresses -LanAddress $lanAddress)
}

function Get-ServiceSupervisionOptionalServiceDefinitions {
    param([Parameter(Mandatory=$true)]$Config)
    $definitions=@()
    $root=[string]$Config.DeploymentRoot
    $runtime=[string]$Config.RuntimeDirectory
    $studiesIndex=Join-Path (Join-Path $root 'dist\studies') 'index.html'
    if(Test-Path -LiteralPath $studiesIndex -PathType Leaf){
        $studiesArguments='node_modules/vite/bin/vite.js preview web --outDir ../dist/studies --host 127.0.0.1 --port 4173 --strictPort'
        $definitions+=[pscustomobject]@{
            Name='studies'
            Role='studies'
            Port=4173
            ExpectedPath=[string]$Config.NodePath
            WorkingDirectory=$root
            LaunchArguments=$studiesArguments
            LegacyArguments=$studiesArguments
            PidFile=(Join-Path $runtime 'studies.pid')
            OutputLog=(Join-Path $runtime 'studies.log')
            ErrorLog=(Join-Path $runtime 'studies-error.log')
            ProbeUrl='http://127.0.0.1:4173/'
            AllowedListenerAddresses=@('127.0.0.1','::1')
            StartupAttempts=45
            StartupDelayMilliseconds=750
            ConsecutiveSuccesses=1
            UseProbe=$true
            Optional=$true
        }
    }
    $jellyfinExe=Join-Path (Join-Path $root '.tools\jellyfin') 'jellyfin.exe'
    $jellyfinConfig=Join-Path (Join-Path $runtime 'jellyfin\config') 'network.xml'
    if((Test-Path -LiteralPath $jellyfinExe -PathType Leaf) -and (Test-Path -LiteralPath $jellyfinConfig -PathType Leaf)){
        $jellyfinArguments='--datadir "../../.runtime/jellyfin" --configdir "../../.runtime/jellyfin/config" --cachedir "D:\MediaManager\Processing\JellyfinCache" --webdir "jellyfin-web" --ffmpeg "ffmpeg.exe" --nonetchange'
        $jellyfinAllowed=@(Get-ServiceSupervisionJellyfinAllowedAddresses -DeploymentRoot $root)
        $definitions+=[pscustomobject]@{
            Name='jellyfin'
            Role='jellyfin'
            Port=18096
            ExpectedPath=$jellyfinExe
            WorkingDirectory=(Split-Path -Parent $jellyfinExe)
            LaunchArguments=$jellyfinArguments
            LegacyArguments=$jellyfinArguments
            PidFile=(Join-Path $runtime 'jellyfin.pid')
            OutputLog=(Join-Path $runtime 'jellyfin.log')
            ErrorLog=(Join-Path $runtime 'jellyfin-error.log')
            ProbeUrl='http://127.0.0.1:18096/health'
            AllowedListenerAddresses=$jellyfinAllowed
            StartupAttempts=30
            StartupDelayMilliseconds=1000
            ConsecutiveSuccesses=1
            UseProbe=$true
            Optional=$true
        }
    }
    return @($definitions)
}

function Write-ServiceSupervisionFastState {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)]$Config,
        $Manifest,
        $DependencyDefinitions,
        $ServiceDefinitions,
        $Results,
        [hashtable]$Adapters=@{}
    )
    try{
        $root=$DeploymentRoot
        $resultByName=@{}
        foreach($item in @($Results)){
            if($null -eq $item){continue}
            $resultByName[[string](Get-RecoveryField $item 'Name')]=$item
        }
        $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-ServiceSupervisionNativeProcessStartIdentity}
        $getFastTicks=Get-RecoveryAdapter $Adapters 'GetFastProcessStartTicks' ${function:Get-ServiceSupervisionFastProcessStartTicks}
        $services=@()
        foreach($service in @($ServiceDefinitions)){
            $name=[string](Get-RecoveryField $service 'Name')
            if(-not $resultByName.ContainsKey($name)){return $false}
            $result=$resultByName[$name]
            if(-not [bool](Get-RecoveryField $result 'Healthy')){return $false}
            $processIdRaw=Get-RecoveryField $result 'ProcessId'
            if($null -eq $processIdRaw){return $false}
            $processId=0
            if(-not [int]::TryParse([string]$processIdRaw,[ref]$processId) -or $processId -lt 1){return $false}
            $startIdentity=[string](& $getStartIdentity $processId)
            $startTicks=[string](& $getFastTicks $processId)
            if([string]::IsNullOrWhiteSpace($startIdentity) -or [string]::IsNullOrWhiteSpace($startTicks)){return $false}
            $port=0
            $addresses=@()
            $probe='none'
            if($name -eq 'api'){$port=[int]$Config.ApiPort; $addresses=@('127.0.0.1','::1'); $probe='api'}
            elseif($name -eq 'web-chat'){$port=[int]$Config.WebChatPort; $addresses=@('127.0.0.1'); $probe='webchat'}
            elseif($name -eq 'studies'){$port=4173; $addresses=@('127.0.0.1','::1'); $probe='studies'}
            elseif($name -eq 'jellyfin'){$port=18096; $addresses=@(Get-ServiceSupervisionJellyfinAllowedAddresses -DeploymentRoot ([string]$Config.DeploymentRoot)); $probe='jellyfin'}
            elseif($name -ne 'worker'){return $false}
            $services+=[pscustomobject][ordered]@{
                name=$name
                processId=[int]$processId
                startIdentity=$startIdentity
                startTicks=$startTicks
                port=[int]$port
                addresses=@($addresses)
                probe=$probe
            }
        }
        $dependencies=@()
        foreach($definition in @($DependencyDefinitions)){
            $name=[string](Get-RecoveryField $definition 'Name')
            if([string]::IsNullOrWhiteSpace($name)){continue}
            if(-not $resultByName.ContainsKey($name)){return $false}
            $result=$resultByName[$name]
            if(-not [bool](Get-RecoveryField $result 'Healthy')){return $false}
            $processIdRaw=Get-RecoveryField $result 'ProcessId'
            if($null -eq $processIdRaw){return $false}
            $processId=0
            if(-not [int]::TryParse([string]$processIdRaw,[ref]$processId) -or $processId -lt 1){return $false}
            $endpoint=Get-ServiceSupervisionDependencyEndpoint -Name $name
            if($null -eq $endpoint){return $false}
            $startIdentity=[string](& $getStartIdentity $processId)
            $startTicks=[string](& $getFastTicks $processId)
            if([string]::IsNullOrWhiteSpace($startIdentity) -or [string]::IsNullOrWhiteSpace($startTicks)){return $false}
            $dependencies+=[pscustomobject][ordered]@{
                name=$name
                processId=[int]$processId
                startIdentity=$startIdentity
                startTicks=$startTicks
                port=[int]$endpoint.Port
                addresses=@($endpoint.Addresses)
                probe=[string]$endpoint.Probe
            }
        }
        $files=@()
        $manifestFiles=@((Get-RecoveryField $Manifest 'files') | Where-Object { $null -ne $_ })
        if($manifestFiles.Count -lt 1){return $false}
        foreach($manifestFile in $manifestFiles){
            $relativePath=ConvertTo-ServiceSupervisionRelativePath ([string](Get-RecoveryField $manifestFile 'relativePath'))
            $expectedBytes=[int64](Get-RecoveryField $manifestFile 'bytes')
            $full=Join-Path $root ($relativePath.Replace('/','\'))
            $item=Get-Item -LiteralPath $full -Force -ErrorAction Stop
            if($null -eq $item -or $item.PSIsContainer -or (Test-ServiceSupervisionReparseItem $item) -or -not [string]::IsNullOrEmpty((Get-ServiceSupervisionItemLinkType $item))){return $false}
            if([int64]$item.Length -ne $expectedBytes){return $false}
            $identity=Get-RecoveryFileIdentity -Path $full
            $files+=[pscustomobject][ordered]@{
                relativePath=$relativePath
                bytes=[int64]$expectedBytes
                lastWriteTimeUtcTicks=[string]$item.LastWriteTimeUtc.Ticks
                identity=[string]$identity
            }
        }
        $envRelativePath=[string](Get-RecoveryField $Manifest 'envRelativePath')
        if([string]::IsNullOrWhiteSpace($envRelativePath)){$envRelativePath='.env'}
        $envRelativePath=ConvertTo-ServiceSupervisionRelativePath $envRelativePath
        $envFull=Join-Path $root ($envRelativePath.Replace('/','\'))
        $envItem=Get-Item -LiteralPath $envFull -Force -ErrorAction Stop
        if($null -eq $envItem -or $envItem.PSIsContainer -or (Test-ServiceSupervisionReparseItem $envItem)){return $false}
        $envLinkType=Get-ServiceSupervisionItemLinkType $envItem
        if(-not [string]::IsNullOrEmpty($envLinkType)){
            if($envLinkType -ine 'HardLink'){return $false}
            if(-not (Test-ServiceSupervisionTrustedEnvHardlink -DeploymentRoot $root -Path $envFull)){return $false}
        }
        $envIdentity=Get-RecoveryFileIdentity -Path $envFull
        $manifestSha=Get-ServiceSupervisionFileSha256Hex -Path $Config.DeploymentManifestFile
        $nowSeconds=Get-ServiceSupervisionUtcUnixSeconds
        $document=[pscustomobject][ordered]@{
            schema='media-manager-service-supervision-fast-v1'
            deploymentRoot=$root
            manifestFile=$Config.DeploymentManifestFile
            manifestSha256=$manifestSha
            verifiedAtEpochSeconds=[int64]$nowSeconds
            checkedAtEpochSeconds=[int64]$nowSeconds
            files=@($files)
            env=[pscustomobject][ordered]@{
                relativePath=$envRelativePath
                bytes=[int64]$envItem.Length
                lastWriteTimeUtcTicks=[string]$envItem.LastWriteTimeUtc.Ticks
                identity=[string]$envIdentity
            }
            services=@($services)
            dependencies=@($dependencies)
        }
        $json=ConvertTo-Json -InputObject $document -Depth 8 -Compress
        $writeFast=Get-RecoveryAdapter $Adapters 'WriteFastState' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
        & $writeFast $Config.FastStateFile $json
        return $true
    }catch{return $false}
}

function Invoke-ServiceSupervisionFastHealthy {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)]$Config,
        [hashtable]$Adapters=@{}
    )
    try{
        $readFast=Get-RecoveryAdapter $Adapters 'ReadFastState' {
            param($path)
            if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
            try{return [IO.File]::ReadAllText($path)}catch{return $null}
        }
        $rawFast=& $readFast $Config.FastStateFile
        if([string]::IsNullOrWhiteSpace([string]$rawFast)){return $null}
        $fast=$null
        try{$fast=ConvertFrom-Json -InputObject ([string]$rawFast) -ErrorAction Stop}catch{return $null}
        if($null -eq $fast){return $null}
        if([string](Get-RecoveryField $fast 'schema') -cne 'media-manager-service-supervision-fast-v1'){return $null}
        if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $fast 'deploymentRoot')) $DeploymentRoot)){return $null}
        if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $fast 'manifestFile')) $Config.DeploymentManifestFile)){return $null}
        $manifestSha=''
        try{$manifestSha=Get-ServiceSupervisionFileSha256Hex -Path $Config.DeploymentManifestFile}catch{return $null}
        if([string](Get-RecoveryField $fast 'manifestSha256') -cne $manifestSha){return $null}
        $verifiedAtRaw=Get-RecoveryField $fast 'verifiedAtEpochSeconds'
        if($null -eq $verifiedAtRaw){return $null}
        $verifiedAt=0
        if(-not [int64]::TryParse([string]$verifiedAtRaw,[ref]$verifiedAt) -or $verifiedAt -le 0){return $null}
        $fastNow=Get-ServiceSupervisionUtcUnixSeconds
        if($fastNow -lt $verifiedAt -or ($fastNow-$verifiedAt) -ge 3600){return $null}
        $readState=Get-RecoveryAdapter $Adapters 'ReadState' {
            param($path)
            if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
            try{return [IO.File]::ReadAllText($path)}catch{return $null}
        }
        $rawState=& $readState $Config.StateFile
        $state=ConvertFrom-ServiceSupervisionState -Json ([string]$rawState)
        foreach($stateEntry in @($state.services.Values)){
            if($null -eq $stateEntry){continue}
            if([int]$stateEntry.failures -gt 0 -or [int64]$stateEntry.nextAttemptEpochSeconds -ne 0 -or $null -ne $stateEntry.probation -or $null -ne $stateEntry.outage){return $null}
        }
        if(-not (Test-ServiceSupervisionNativeRootLinks -DeploymentRoot $Config.DeploymentRoot)){return $null}
        $files=@((Get-RecoveryField $fast 'files') | Where-Object { $null -ne $_ })
        if($files.Count -lt 1){return $null}
        foreach($fileEntry in $files){
            $relativePath=ConvertTo-ServiceSupervisionRelativePath ([string](Get-RecoveryField $fileEntry 'relativePath'))
            $full=Join-Path $Config.DeploymentRoot ($relativePath.Replace('/','\'))
            $item=$null
            try{$item=Get-Item -LiteralPath $full -Force -ErrorAction Stop}catch{return $null}
            if($null -eq $item -or $item.PSIsContainer -or (Test-ServiceSupervisionReparseItem $item) -or -not [string]::IsNullOrEmpty((Get-ServiceSupervisionItemLinkType $item))){return $null}
            if([string]$item.Length -ne [string](Get-RecoveryField $fileEntry 'bytes')){return $null}
            if([string]$item.LastWriteTimeUtc.Ticks -ne [string](Get-RecoveryField $fileEntry 'lastWriteTimeUtcTicks')){return $null}
            $identity=''
            try{$identity=Get-RecoveryFileIdentity -Path $full}catch{return $null}
            if([string]$identity -cne [string](Get-RecoveryField $fileEntry 'identity')){return $null}
        }
        $envInfo=Get-RecoveryField $fast 'env'
        if($null -eq $envInfo){return $null}
        $envRelativePath=ConvertTo-ServiceSupervisionRelativePath ([string](Get-RecoveryField $envInfo 'relativePath'))
        $envFull=Join-Path $Config.DeploymentRoot ($envRelativePath.Replace('/','\'))
        $envItem=$null
        try{$envItem=Get-Item -LiteralPath $envFull -Force -ErrorAction Stop}catch{return $null}
        if($null -eq $envItem -or $envItem.PSIsContainer -or (Test-ServiceSupervisionReparseItem $envItem)){return $null}
        $envLinkType=Get-ServiceSupervisionItemLinkType $envItem
        if(-not [string]::IsNullOrEmpty($envLinkType)){
            if($envLinkType -ine 'HardLink'){return $null}
            if(-not (Test-ServiceSupervisionTrustedEnvHardlink -DeploymentRoot $Config.DeploymentRoot -Path $envFull)){return $null}
        }
        if([string]$envItem.Length -ne [string](Get-RecoveryField $envInfo 'bytes')){return $null}
        if([string]$envItem.LastWriteTimeUtc.Ticks -ne [string](Get-RecoveryField $envInfo 'lastWriteTimeUtcTicks')){return $null}
        $envIdentity=''
        try{$envIdentity=Get-RecoveryFileIdentity -Path $envFull}catch{return $null}
        if([string]$envIdentity -cne [string](Get-RecoveryField $envInfo 'identity')){return $null}
        $verifyFastVolume=Get-RecoveryAdapter $Adapters 'VerifyVolumeFast' { param($rootPath) Test-ServiceSupervisionFastVolume -DeploymentRoot $rootPath }
        if(-not (& $verifyFastVolume $Config.DeploymentRoot)){return $null}
        $testWebChatSupported=Get-RecoveryAdapter $Adapters 'TestWebChatSupported' { param($rootPath) Test-RecoveryWebChatSupported -DeploymentRoot $rootPath }
        $webChatEnabled=([bool]$Config.WebChatConfigured -and [bool](& $testWebChatSupported $Config.DeploymentRoot))
        $expectedServices=@('api','worker')
        if($webChatEnabled){$expectedServices+='web-chat'}
        foreach($optionalDefinition in @(Get-ServiceSupervisionOptionalServiceDefinitions -Config $Config)){
            $expectedServices+=[string]$optionalDefinition.Name
        }
        $fastServices=@((Get-RecoveryField $fast 'services') | Where-Object { $null -ne $_ })
        if($fastServices.Count -ne $expectedServices.Count){return $null}
        foreach($name in $expectedServices){
            if(@($fastServices | Where-Object { [string]$_.name -ceq [string]$name }).Count -ne 1){return $null}
        }
        $getDependencies=Get-RecoveryAdapter $Adapters 'GetDependencies' { param($rootPath) return @(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $rootPath -Adapters $Adapters) }
        $dependencyDefinitions=@(& $getDependencies $Config.DeploymentRoot | Where-Object { $null -ne $_ })
        $expectedDependencies=@($dependencyDefinitions | ForEach-Object { [string](Get-RecoveryField $_ 'Name') } | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Sort-Object)
        $fastDependencies=@((Get-RecoveryField $fast 'dependencies') | Where-Object { $null -ne $_ })
        if($fastDependencies.Count -ne $expectedDependencies.Count){return $null}
        $fastDependencyNames=@($fastDependencies | ForEach-Object { [string]$_.name } | Sort-Object)
        for($index=0;$index -lt $expectedDependencies.Count;$index++){
            if([string]$fastDependencyNames[$index] -cne [string]$expectedDependencies[$index]){return $null}
        }
        $getFastTicks=Get-RecoveryAdapter $Adapters 'GetFastProcessStartTicks' ${function:Get-ServiceSupervisionFastProcessStartTicks}
        $getFastListeners=Get-RecoveryAdapter $Adapters 'GetFastListeners' { @(Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue) }
        $testFastProbe=Get-RecoveryAdapter $Adapters 'TestFastProbe' { param($probeName,$probeConfig) return (Test-ServiceSupervisionFastDependencyProbe -Name $probeName -Config $probeConfig -Adapters $Adapters) }
        $testApi=Get-RecoveryAdapter $Adapters 'TestApi' { param($url) return (Test-RecoveryHttpStatus -Url $url -AllowedStatusCodes @(200,401) -TimeoutSeconds 3) }
        $listeners=@(& $getFastListeners | Where-Object { $null -ne $_ })
        $results=New-Object System.Collections.ArrayList
        $allEntries=@($fastDependencies)+@($fastServices)
        foreach($entry in $allEntries){
            $name=[string]$entry.name
            $processId=0
            if(-not [int]::TryParse([string]$entry.processId,[ref]$processId) -or $processId -lt 1){return $null}
            $storedTicks=[string]$entry.startTicks
            if([string]::IsNullOrWhiteSpace($storedTicks)){return $null}
            $actualTicks=[string](& $getFastTicks $processId)
            if([string]::IsNullOrWhiteSpace($actualTicks) -or $actualTicks -cne $storedTicks){return $null}
            if($expectedServices -contains $name){
                $pidFile=$null
                if($name -eq 'api'){$pidFile=$Config.ApiPidFile}
                elseif($name -eq 'worker'){$pidFile=$Config.WorkerPidFile}
                elseif($name -eq 'web-chat'){$pidFile=$Config.WebChatPidFile}
                elseif($name -eq 'studies'){$pidFile=Join-Path $Config.RuntimeDirectory 'studies.pid'}
                elseif($name -eq 'jellyfin'){$pidFile=Join-Path $Config.RuntimeDirectory 'jellyfin.pid'}
                if($null -eq $pidFile){return $null}
                $pidInfo=Read-RecoveryPidFile -Path $pidFile
                if(-not $pidInfo.Valid -or [int]$pidInfo.Value -ne $processId){return $null}
                $recordedStart=[string](Get-RecoveryField $pidInfo 'StartIdentity')
                if([string]::IsNullOrWhiteSpace($recordedStart)){return $null}
                $storedStartIdentity=$entry.startIdentity
                if($storedStartIdentity -is [DateTime]){$storedStartIdentity=$storedStartIdentity.ToUniversalTime().ToString('o',[Globalization.CultureInfo]::InvariantCulture)}else{$storedStartIdentity=[string]$storedStartIdentity}
                if(-not (Test-RecoveryStartIdentityEqual $recordedStart $storedStartIdentity)){return $null}
            }
            $port=0
            if($null -ne (Get-RecoveryField $entry 'port')){$port=[int](Get-RecoveryField $entry 'port')}
            if($port -gt 0){
                $addresses=@((Get-RecoveryField $entry 'addresses') | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_ })
                if($addresses.Count -eq 0){return $null}
                $owned=$false
                foreach($listener in $listeners){
                    $listenerPort=0
                    $ownerId=0
                    if(-not [int]::TryParse([string](Get-RecoveryField $listener 'LocalPort'),[ref]$listenerPort)){continue}
                    if($listenerPort -ne $port){continue}
                    if(-not [int]::TryParse([string](Get-RecoveryField $listener 'OwningProcess'),[ref]$ownerId)){continue}
                    if($ownerId -ne $processId){continue}
                    $address=[string](Get-RecoveryField $listener 'LocalAddress')
                    if($addresses -contains $address){$owned=$true;break}
                }
                if(-not $owned){return $null}
            }
            $probe=[string](Get-RecoveryField $entry 'probe')
            if($probe -eq 'api'){
                if(-not (& $testApi $Config.ApiProbeUrl)){return $null}
            }elseif($probe -eq 'webchat'){
                if(-not (& $testApi $Config.WebChatProbeUrl)){return $null}
            }elseif($probe -eq 'studies'){
                if(-not (& $testApi 'http://127.0.0.1:4173/')){return $null}
            }elseif($probe -eq 'jellyfin'){
                if(-not (& $testApi 'http://127.0.0.1:18096/health')){return $null}
            }elseif(@('postgres','redis','flaresolverr','prowlarr','komga','qbittorrent','komga-relay') -contains $probe){
                if(-not (& $testFastProbe $probe $Config)){return $null}
            }elseif($probe -ne 'none' -and $probe -ne 'listener'){
                return $null
            }
            [void]$results.Add([pscustomobject]@{
                Name=$name
                Status='Healthy'
                ProcessId=$processId
                Started=$false
                Healthy=$true
                PidRepaired=$false
                Recovered=$false
                Attempts=0
                Error=$null
                CooldownUntilEpochSeconds=$null
            })
        }
        return [pscustomobject]@{ Status='Ready'; Paused=$false; Services=@($results.ToArray()); VolumeAttempts=0; Fast=$true }
    }catch{return $null}
}

function Write-ServiceSupervisionLastRunResult {
    param(
        [Parameter(Mandatory=$true)][string]$DeploymentRoot,
        [Parameter(Mandatory=$true)][string]$Status,
        [int]$ExitCode=0,
        [AllowNull()][AllowEmptyString()][string]$Error='',
        [int64]$StartedAtEpochSeconds=0,
        [int64]$DurationMilliseconds=0,
        [hashtable]$Adapters=@{}
    )
    try{
        $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $DeploymentRoot
        $runtime=[IO.Path]::GetDirectoryName($config.LastRunFile)
        if(!(Test-Path -LiteralPath $runtime -PathType Container)){New-Item -ItemType Directory -Path $runtime -Force | Out-Null}
        $boundedError=$null
        if(-not [string]::IsNullOrWhiteSpace($Error)){$boundedError=ConvertTo-ServiceSupervisionBoundedReason -Reason $Error}
        $nowSeconds=Get-ServiceSupervisionUtcUnixSeconds
        $document=[pscustomobject][ordered]@{
            schema='media-manager-service-supervision-last-run-v1'
            status=[string]$Status
            exitCode=[int]$ExitCode
            error=$boundedError
            startedAtEpochSeconds=[int64]$StartedAtEpochSeconds
            finishedAtEpochSeconds=[int64]$nowSeconds
            durationMilliseconds=[int64]$DurationMilliseconds
        }
        $json=ConvertTo-Json -InputObject $document -Compress
        $write=Get-RecoveryAdapter $Adapters 'WriteLastRun' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
        & $write $config.LastRunFile $json
        return $true
    }catch{return $false}
}

function Get-ServiceSupervisionNativeProcessOwner {
    param([Parameter(Mandatory=$true)][int]$ProcessId)
    try{
        $item=Get-CimInstance Win32_Process -Filter ('ProcessId='+[int]$ProcessId) -ErrorAction Stop
        if($null -eq $item){return $null}
        $owner=Invoke-CimMethod -InputObject $item -MethodName GetOwner -ErrorAction Stop
        if($null -eq $owner -or [int]$owner.ReturnValue -ne 0){return $null}
        $user=[string]$owner.User
        if([string]::IsNullOrWhiteSpace($user)){return $null}
        $domain=[string]$owner.Domain
        if([string]::IsNullOrWhiteSpace($domain)){return $user}
        return ($domain+'\'+$user)
    }catch{return $null}
}

function Get-ServiceSupervisionDependencyLaunchMetadata {
    param(
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)]$Config,
        [hashtable]$Adapters=@{}
    )
    try{
        $root=[string]$Config.DeploymentRoot
        $runtime=[string]$Config.RuntimeDirectory
        $tools=Join-Path $root '.tools'
        switch($Name){
            'postgres' {
                $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'pgsql\bin') 'postgres.exe')
                $dataDirectory=Get-RecoveryCanonicalPathOrFull (Join-Path $runtime 'pg')
                $matcher=({ param($Process)
                    $cmd=[string](Get-RecoveryField $Process 'CommandLine')
                    if($cmd -match '(?i)(^|\s)postgres:'){return $false}
                    $parsed=Get-RecoveryPostgresCommandDataDirectory -CommandLine $cmd
                    if([string]::IsNullOrWhiteSpace($parsed)){return $false}
                    try{$canonical=Get-RecoveryCanonicalPathOrFull $parsed}catch{return $false}
                    return (Test-RecoveryPathEqual $canonical $dataDirectory)
                }.GetNewClosure())
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments=('-D "'+$dataDirectory+'"'); RequiredTokens=@('-D',$dataDirectory); Matcher=$matcher; PidFile=$null; Adoptable=$false; RefuseReason=('PostgreSQL is launched through pg_ctl and cannot be adopted automatically without a verified postmaster.pid; inspect Get-CimInstance Win32_Process -Filter "Name=''postgres.exe''" and '+$dataDirectory+'\postmaster.pid; stop only the verified managed postgres process if needed, then run the normal manual startup from the live folder or supervisor -Run.') }
            }
            'redis' {
                $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'redis\Memurai') 'memurai.exe')
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments='local.conf'; RequiredTokens=@('local.conf'); Matcher=$null; PidFile=(Join-Path $runtime 'redis.pid'); Adoptable=$true; RefuseReason='' }
            }
            'flaresolverr' {
                $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'FlareSolverr\flaresolverr') 'flaresolverr.exe')
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments=''; RequiredTokens=@(); Matcher=$null; PidFile=(Join-Path (Join-Path $runtime 'flaresolverr') 'flaresolverr.pid'); Adoptable=$true; RefuseReason='' }
            }
            'prowlarr' {
                $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'Prowlarr') 'Prowlarr.Console.exe')
                $runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $root
                $folder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'indexer'
                $arguments='-nobrowser -data="'+$folder+'"'
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments=$arguments; RequiredTokens=@('-nobrowser',$folder); Matcher=$null; PidFile=(Join-Path $folder 'profile.pid'); Adoptable=$true; RefuseReason='' }
            }
            'komga' {
                $exe=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'java\bin') 'java.exe')
                $port=Get-RecoveryRehearsalPort -Name 'KOMGA_PORT' -Default 25601
                $arguments="-Xmx768m -jar ../../.tools/komga.jar --server.address=127.0.0.1 --server.port=$port --komga.config-dir=. --komga.libraries-scan-cron=- --komga.check-new-version=false"
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments=$arguments; RequiredTokens=@('komga.jar',"--server.port=$port",'--server.address=127.0.0.1'); Matcher=$null; PidFile=(Join-Path $runtime 'komga.pid'); Adoptable=$true; RefuseReason='' }
            }
            'qbittorrent' {
                $resolveExe=Get-RecoveryAdapter $Adapters 'ResolveQbittorrentExecutable' {
                    if((Test-RecoveryRehearsalMode) -and -not [string]::IsNullOrWhiteSpace([string]$env:MM_REHEARSAL_QBITTORRENT_EXE)){
                        $rehearsalExe=[string]$env:MM_REHEARSAL_QBITTORRENT_EXE
                        if(Test-Path -LiteralPath $rehearsalExe -PathType Leaf){return (Get-RecoveryCanonicalPath -Path $rehearsalExe)}
                    }
                    $candidate='C:\Program Files\qBittorrent\qbittorrent.exe'
                    if(Test-Path -LiteralPath $candidate -PathType Leaf){return (Get-RecoveryCanonicalPath -Path $candidate)}
                    return $null
                }
                $exe=[string](& $resolveExe)
                if([string]::IsNullOrWhiteSpace($exe)){return $null}
                $runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $root
                $folder=Get-RecoveryVerifiedRuntimeChildPath -RuntimeRoot $runtimeRoot -RelativePath 'qbittorrent'
                $arguments='--profile="'+$folder+'" --no-splash --confirm-legal-notice'
                return [pscustomobject]@{ ExpectedPath=$exe; LaunchArguments=$arguments; RequiredTokens=@('--profile=',$folder,'--confirm-legal-notice'); Matcher=$null; PidFile=(Join-Path $folder 'qbittorrent.pid'); Adoptable=$true; RefuseReason='' }
            }
            'komga-relay' {
                $node=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $tools 'node-v24.24.0-win-x64') 'node.exe')
                $scriptPath=Get-RecoveryCanonicalPathOrFull (Join-Path (Join-Path $root 'scripts') 'komga-relay.mjs')
                $matcher=({ param($Process) Test-RecoveryKomgaRelayProcess -Process $Process -ExpectedNodePath $node }.GetNewClosure())
                return [pscustomobject]@{ ExpectedPath=$node; LaunchArguments=('"'+$scriptPath+'"'); RequiredTokens=@('komga-relay.mjs'); Matcher=$matcher; PidFile=(Join-Path $runtime 'komga-relay.pid'); Adoptable=$true; RefuseReason='' }
            }
            default { return $null }
        }
    }catch{return $null}
}

function Get-ServiceSupervisionLaunchAttemptFile {
    param([Parameter(Mandatory=$true)]$Config,[Parameter(Mandatory=$true)][string]$Name)
    return (Join-Path $Config.RuntimeDirectory ('service-supervision.attempt.'+$Name+'.json'))
}

function Get-ServiceSupervisionAttemptStatusLines {
    param([Parameter(Mandatory=$true)]$Config)
    $lines=@()
    try{
        $runtime=[string]$Config.RuntimeDirectory
        if(-not (Test-Path -LiteralPath $runtime -PathType Container)){return @()}
        $files=@(Get-ChildItem -LiteralPath $runtime -Filter 'service-supervision.attempt.*.json' -File -Force -ErrorAction SilentlyContinue | Sort-Object Name)
        foreach($file in $files){
            $attempt=$null
            try{$attempt=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($file.FullName)) -ErrorAction Stop}catch{$attempt=$null}
            $name=[string](Get-RecoveryField $attempt 'name')
            if([string]::IsNullOrWhiteSpace($name)){$name='unknown'}
            $expected=[string](Get-RecoveryField $attempt 'expectedPath')
            $lines+='  LaunchAttempt: '+$name+' (expected '+$expected+')'
            if($name -eq 'postgres'){
                $lines+='    PostgreSQL is launched through pg_ctl and cannot be adopted automatically without a verified postmaster.pid. Check Get-CimInstance Win32_Process -Filter "Name=''postgres.exe''" and .runtime\pg\postmaster.pid; stop only the verified managed postgres process if needed, then run the normal manual startup from the live folder or supervisor -Run.'
            }else{
                $lines+='    An interrupted launch is adopted only when exactly one process matches the exact executable, arguments, deployment root, current user and attempt start-time window. Check matching processes; if one is ours, run supervisor -Run to record it; if none remain, the next -Run clears the stale attempt.'
            }
        }
    }catch{}
    return @($lines)
}

function Write-ServiceSupervisionLaunchAttempt {
    param(
        [Parameter(Mandatory=$true)]$Config,
        [Parameter(Mandatory=$true)][string]$Name,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [AllowNull()][AllowEmptyString()][string]$LaunchArguments='',
        [AllowNull()][AllowEmptyString()][string]$LegacyArguments=''
    )
    try{
        $path=Get-ServiceSupervisionLaunchAttemptFile -Config $Config -Name $Name
        $document=[pscustomobject][ordered]@{
            schema='media-manager-service-supervision-attempt-v1'
            deploymentRoot=[string]$Config.DeploymentRoot
            name=$Name
            expectedPath=$ExpectedPath
            launchArguments=[string]$LaunchArguments
            legacyArguments=[string]$LegacyArguments
            attemptedAtUtcTicks=[string][DateTime]::UtcNow.Ticks
        }
        Write-ServiceSupervisionTextFile -Path $path -Text (ConvertTo-Json -InputObject $document -Compress)
        return $true
    }catch{return $false}
}

function Remove-ServiceSupervisionLaunchAttempt {
    param([Parameter(Mandatory=$true)]$Config,[Parameter(Mandatory=$true)][string]$Name)
    try{
        $path=Get-ServiceSupervisionLaunchAttemptFile -Config $Config -Name $Name
        if(Test-Path -LiteralPath $path -PathType Leaf){Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue}
    }catch{}
}

function Set-ServiceSupervisionLaunchAttemptAside {
    param(
        [Parameter(Mandatory=$true)]$Config,
        [Parameter(Mandatory=$true)][string]$Name
    )
    try{
        $path=Get-ServiceSupervisionLaunchAttemptFile -Config $Config -Name $Name
        if(-not (Test-Path -LiteralPath $path -PathType Leaf)){return $false}
        $stale=$path+'.stale'
        try{
            [IO.File]::Copy($path,$stale,$true)
            [IO.File]::Delete($path)
        }catch{
            Remove-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
        }
        return $true
    }catch{return $false}
}

function Invoke-ServiceSupervisionAttemptRecovery {
    param(
        [Parameter(Mandatory=$true)]$Config,
        [Parameter(Mandatory=$true)]$Service,
        [Parameter(Mandatory=$true)][string]$ExpectedPath,
        [Parameter(Mandatory=$true)][AllowNull()][AllowEmptyString()][string]$LaunchArguments,
        [string[]]$RequiredTokens=$null,
        [scriptblock]$Matcher=$null,
        [bool]$Adoptable=$true,
        [AllowNull()][AllowEmptyString()][string]$RefuseReason='',
        [bool]$IgnoreOutOfWindowMatches=$false,
        [switch]$NeverBlock,
        [scriptblock]$FindProcesses,
        [scriptblock]$GetProcessStartIdentity,
        [scriptblock]$Log,
        [hashtable]$Adapters=@{}
    )
    $name=[string]$Service.Name
    $path=Get-ServiceSupervisionLaunchAttemptFile -Config $Config -Name $name
    if(-not (Test-Path -LiteralPath $path -PathType Leaf)){return}
    $setAsideAndLog={
        param([string]$reason)
        $null=Set-ServiceSupervisionLaunchAttemptAside -Config $Config -Name $name
        & $Log ($name+' launch attempt record set aside: '+$reason)
    }.GetNewClosure()
    $attempt=$null
    try{$attempt=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($path)) -ErrorAction Stop}catch{
        if($NeverBlock){& $setAsideAndLog 'unreadable launch attempt record'; return}
        throw "Unreadable launch attempt record for $name; preserving existing processes"
    }
    if($null -eq $attempt -or [string](Get-RecoveryField $attempt 'schema') -cne 'media-manager-service-supervision-attempt-v1'){
        if($NeverBlock){& $setAsideAndLog 'invalid launch attempt record'; return}
        throw "Invalid launch attempt record for $name; preserving existing processes"
    }
    if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $attempt 'deploymentRoot')) ([string]$Config.DeploymentRoot))){
        if($NeverBlock){& $setAsideAndLog 'attempt record belongs to another deployment root'; return}
        throw "Launch attempt record for $name belongs to another deployment root; preserving existing processes"
    }
    if([string](Get-RecoveryField $attempt 'name') -cne $name){
        if($NeverBlock){& $setAsideAndLog 'attempt record name mismatch'; return}
        throw "Launch attempt record name mismatch for $name; preserving existing processes"
    }
    if(-not (Test-RecoveryPathEqual ([string](Get-RecoveryField $attempt 'expectedPath')) $ExpectedPath)){
        if($NeverBlock){& $setAsideAndLog 'attempt record executable mismatch'; return}
        throw "Launch attempt record executable mismatch for $name; preserving existing processes"
    }
    if([string](Get-RecoveryField $attempt 'launchArguments') -cne $LaunchArguments){
        if($NeverBlock){& $setAsideAndLog 'attempt record arguments mismatch'; return}
        throw "Launch attempt record arguments mismatch for $name; preserving existing processes"
    }
    $attemptTicks=0
    if(-not [int64]::TryParse([string](Get-RecoveryField $attempt 'attemptedAtUtcTicks'),[ref]$attemptTicks) -or $attemptTicks -le 0){
        if($NeverBlock){& $setAsideAndLog 'attempt record has no valid timestamp'; return}
        throw "Launch attempt record has no valid timestamp for $name; preserving existing processes"
    }
    if($null -eq $RequiredTokens){$RequiredTokens=@($LaunchArguments)}
    $tokens=@($RequiredTokens | Where-Object { $null -ne $_ })
    $matcher=$Matcher
    if($null -eq $matcher -and -not [string]::IsNullOrWhiteSpace($LaunchArguments)){
        $matcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $LaunchArguments }).GetNewClosure()
    }
    $candidates=@(& $FindProcesses $ExpectedPath | Where-Object { $null -ne $_ })
    $matched=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $ExpectedPath -RequiredTokens $tokens -Matcher $matcher)
    if($matched.Count -eq 0){
        if($NeverBlock){& $setAsideAndLog 'no matching process'}
        else{
            & $Log ($name+' cleared stale launch attempt record (no matching process)')
            Remove-ServiceSupervisionLaunchAttempt -Config $Config -Name $name
        }
        return
    }
    $getProcessOwner=Get-RecoveryAdapter $Adapters 'GetProcessOwner' ${function:Get-ServiceSupervisionNativeProcessOwner}
    $currentUser=Get-ServiceSupervisionCurrentUserId -Adapters $Adapters
    $skewTicks=[TimeSpan]::FromSeconds(2).Ticks
    $windowTicks=[TimeSpan]::FromMinutes(10).Ticks
    $verified=@()
    $outOfWindow=0
    foreach($candidate in $matched){
        $processId=[int](Get-RecoveryField $candidate 'Id')
        $startIdentity=''
        try{$startIdentity=[string](& $GetProcessStartIdentity $processId)}catch{$startIdentity=''}
        $startTime=ConvertTo-RecoveryStartTime $startIdentity
        if($null -eq $startTime){
            if($NeverBlock){& $setAsideAndLog 'matching process start time cannot be verified'; return}
            throw "Unrecorded $name process $processId matches the interrupted launch but its start time cannot be verified; preserving existing process"
        }
        $startTicks=[int64]$startTime.UtcTicks
        if($startTicks -lt ($attemptTicks-$skewTicks) -or $startTicks -gt ($attemptTicks+$windowTicks)){
            if($IgnoreOutOfWindowMatches){$outOfWindow++; continue}
            if($NeverBlock){& $setAsideAndLog 'matching process started outside the attempt window'; return}
            throw "Unrecorded $name process $processId matches arguments but its start time is outside the interrupted launch attempt window; preserving existing process"
        }
        $owner=''
        try{$owner=[string](& $getProcessOwner $processId)}catch{$owner=''}
        if([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($currentUser) -or -not (Test-RecoveryUserIdEqual $owner $currentUser)){
            $ownerText=$owner
            if([string]::IsNullOrWhiteSpace($ownerText)){$ownerText='unknown'}
            throw "Unrecorded $name process $processId belongs to another user ($ownerText) or ownership cannot be verified; preserving existing process"
        }
        $verified+=[pscustomobject]@{ ProcessId=$processId; StartIdentity=$startIdentity }
    }
    if($verified.Count -eq 0){
        if($outOfWindow -gt 0){
            if($NeverBlock){& $setAsideAndLog 'matching process predates the attempt window'}
            else{
                & $Log ($name+' cleared launch attempt record; matching process predates the attempt')
                Remove-ServiceSupervisionLaunchAttempt -Config $Config -Name $name
            }
            return
        }
        if($NeverBlock){& $setAsideAndLog 'no verified matching process'; return}
        throw "No verified process matches the interrupted $name launch attempt; preserving existing processes"
    }
    if(-not $Adoptable){
        $reason=$RefuseReason
        if([string]::IsNullOrWhiteSpace($reason)){$reason='launch cannot be adopted automatically'}
        throw "Unresolved $name launch attempt: $reason"
    }
    if($verified.Count -ne 1){
        if($NeverBlock){& $setAsideAndLog 'multiple matching processes; normal rules decide'; return}
        $ids=@($verified | ForEach-Object { [string]$_.ProcessId })
        throw "Multiple unrecorded $name processes match the interrupted launch attempt ($($ids -join ', ')); preserving existing processes"
    }
    $chosen=$verified[0]
    $pidInfo=Read-RecoveryPidFile -Path $Service.PidFile
    if(-not ($pidInfo.Valid -and [int]$pidInfo.Value -eq [int]$chosen.ProcessId -and (Test-RecoveryStartIdentityEqual ([string]$pidInfo.StartIdentity) ([string]$chosen.StartIdentity)))){
        Write-RecoveryPidFile -Path $Service.PidFile -ProcessId ([int]$chosen.ProcessId) -StartIdentity ([string]$chosen.StartIdentity)
        & $Log ($name+' recovered unrecorded launch attempt (PID '+[int]$chosen.ProcessId+'); wrote verified PID record')
    }else{
        & $Log ($name+' cleared launch attempt record for already recorded PID '+[int]$chosen.ProcessId)
    }
    Remove-ServiceSupervisionLaunchAttempt -Config $Config -Name $name
}

function Invoke-ServiceSupervision {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($DeploymentRoot)){throw 'DeploymentRoot is required'}
    Assert-ServiceSupervisionCycleSettings -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $testStopped=Get-RecoveryAdapter $Adapters 'TestStopped' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $supervisorLock=& $enterLock 'ServiceSupervision' 0
    if($null -eq $supervisorLock){
        return [pscustomobject]@{ Status='Busy'; Paused=$false; Services=@(); VolumeAttempts=0 }
    }
    try{
        if(& $testStopped $config.StoppedFile){
            return [pscustomobject]@{ Status='Stopped'; Paused=$false; Services=@(); VolumeAttempts=0 }
        }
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
            $fastResult=Invoke-ServiceSupervisionFastHealthy -DeploymentRoot $root -Config $config -Adapters $Adapters
            if($null -ne $fastResult){
                if(& $testPause $config.PauseFile){
                    return [pscustomobject]@{ Status='Paused'; Paused=$true; Services=@(); VolumeAttempts=0 }
                }
                return $fastResult
            }
            $deployment=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $Adapters
            $root=$deployment.DeploymentRoot
            $config=$deployment.Configuration
            if(& $testPause $config.PauseFile){
                return [pscustomobject]@{ Status='Paused'; Paused=$true; Services=@(); VolumeAttempts=0 }
            }
            Set-ServiceSupervisionChildPath -NodePath $config.NodePath -PowerShellPath $config.PowerShellPath
            Set-ServiceSupervisionProviderEnvironment -DeploymentRoot $config.DeploymentRoot
            $verifyVolume=Get-RecoveryAdapter $Adapters 'VerifyVolume' {
                param($rootPath)
                if(Test-RecoveryRehearsalMode){return $true}
                Push-Location -LiteralPath $rootPath
                try{
                    & (Join-Path (Join-Path $rootPath 'scripts') 'volume.ps1') | Out-Null
                }finally{
                    Pop-Location
                }
                return $true
            }
            $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
            $verifyAttempt={ param($attempt) & $verifyVolume $config.DeploymentRoot }.GetNewClosure()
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
            $ensureRuntime=Get-ServiceSupervisionEnsureRuntimeAdapter -Adapters $Adapters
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
            $deploymentRootLocal=$config.DeploymentRoot
            $nodePathLocal=$config.NodePath
            $startProcess=Get-RecoveryAdapter $Adapters 'StartProcess' ({
                param($service)
                $servicePath=[string](Get-RecoveryField $service 'ExpectedPath')
                if([string]::IsNullOrWhiteSpace($servicePath)){$servicePath=$nodePathLocal}
                $serviceWorking=[string](Get-RecoveryField $service 'WorkingDirectory')
                if([string]::IsNullOrWhiteSpace($serviceWorking)){$serviceWorking=$deploymentRootLocal}
                $null=Write-ServiceSupervisionLaunchAttempt -Config $config -Name ([string]$service.Name) -ExpectedPath $servicePath -LaunchArguments ([string]$service.LaunchArguments) -LegacyArguments ([string]$service.LegacyArguments)
                Start-RecoveryDetachedProcess -FilePath $servicePath -Arguments $service.LaunchArguments -WorkingDirectory $serviceWorking -StandardOutputPath $service.OutputLog -StandardErrorPath $service.ErrorLog
            }.GetNewClosure())
            $testApi=Get-RecoveryAdapter $Adapters 'TestApi' {
                param($url)
                return (Test-RecoveryHttpStatus -Url $url -AllowedStatusCodes @(200,401) -TimeoutSeconds 3)
            }
            $getProcessStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-ServiceSupervisionNativeProcessStartIdentity}
            $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
            $testWebChatSupported=Get-RecoveryAdapter $Adapters 'TestWebChatSupported' { param($rootPath) Test-RecoveryWebChatSupported -DeploymentRoot $rootPath }
            $webChatConfigured=[bool]$config.WebChatConfigured
            $webChatSupported=[bool](& $testWebChatSupported $config.DeploymentRoot)
            $webChatEnabled=($webChatConfigured -and $webChatSupported)
            if($webChatConfigured -and -not $webChatSupported){& $log 'web-chat configured but this snapshot has no web chat support; skipping web-chat.'}
            $definitions=@(
                [pscustomobject]@{
                    Name='api'
                    Role='api'
                    Port=$config.ApiPort
                    LaunchArguments=$config.ApiArguments
                    LegacyArguments=$config.ApiLegacyArguments
                    EntryPath=$config.EntryPath
                    PidFile=$config.ApiPidFile
                    OutputLog=$config.ApiOutputLog
                    ErrorLog=$config.ApiErrorLog
                    UseProbe=$true
                    ProbeUrl=$config.ApiProbeUrl
                    AllowedListenerAddresses=@('127.0.0.1','::1')
                    StartupAttempts=40
                    StartupDelayMilliseconds=500
                    ConsecutiveSuccesses=1
                },
                [pscustomobject]@{
                    Name='worker'
                    Role='worker'
                    Port=0
                    LaunchArguments=$config.WorkerArguments
                    LegacyArguments=$config.WorkerLegacyArguments
                    EntryPath=$config.EntryPath
                    PidFile=$config.WorkerPidFile
                    OutputLog=$config.WorkerOutputLog
                    ErrorLog=$config.WorkerErrorLog
                    UseProbe=$false
                    ProbeUrl=$null
                    AllowedListenerAddresses=@('127.0.0.1','::1')
                    StartupAttempts=5
                    StartupDelayMilliseconds=600
                    ConsecutiveSuccesses=3
                }
            )
            if($webChatEnabled){
                $definitions+=,[pscustomobject]@{
                    Name='web-chat'
                    Role='web-chat'
                    Port=$config.WebChatPort
                    LaunchArguments=$config.WebChatArguments
                    LegacyArguments=$config.WebChatLegacyArguments
                    EntryPath=$config.EntryPath
                    PidFile=$config.WebChatPidFile
                    OutputLog=$config.WebChatOutputLog
                    ErrorLog=$config.WebChatErrorLog
                    UseProbe=$true
                    ProbeUrl=$config.WebChatProbeUrl
                    AllowedListenerAddresses=@('127.0.0.1')
                    StartupAttempts=30
                    StartupDelayMilliseconds=500
                    ConsecutiveSuccesses=1
                }
            }
            $optionalDefinitions=@(Get-ServiceSupervisionOptionalServiceDefinitions -Config $config)
            $definitions=@($definitions)+@($optionalDefinitions)
            $getDependencies=Get-RecoveryAdapter $Adapters 'GetDependencies' { param($rootPath) return @(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $rootPath -Adapters $Adapters) }
            $invokeDependency=Get-RecoveryAdapter $Adapters 'InvokeDependency' { param($definition,$rootPath,[bool]$checkOnly=$false) return (Invoke-RecoveryManagedDependency -Definition $definition -RepositoryRoot $rootPath -Adapters $Adapters -CheckOnly:$checkOnly) }
            $getBootUptime=Get-RecoveryAdapter $Adapters 'GetBootUptimeMilliseconds' ${function:Get-ServiceSupervisionBootUptimeMilliseconds}
            $earlyBoot=$false
            try{$earlyBoot=([int64](& $getBootUptime) -lt 600000)}catch{$earlyBoot=$false}
            $results=New-Object System.Collections.ArrayList
            $stateChanged=$false
            $anyFailure=$false
            $anyRecovery=$false
            $anyPaused=$false
            $anyProbation=$false
            $dependenciesHealthy=$true
            $dependencyDefinitions=@(& $getDependencies $config.DeploymentRoot | Where-Object { $null -ne $_ })
            foreach($definition in $dependencyDefinitions){
                $dependencyName=[string](Get-RecoveryField $definition 'Name')
                if([string]::IsNullOrWhiteSpace($dependencyName)){continue}
                $dependencyOptional=($dependencyName -eq 'komga-relay')
                if(& $testPause $config.PauseFile){
                    $anyPaused=$true
                    $dependenciesHealthy=$false
                    [void]$results.Add([pscustomobject]@{
                        Name=$dependencyName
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
                $dependencyState=Get-ServiceSupervisionServiceState -State $state -Name $dependencyName
                $nextAttempt=[int64]$dependencyState.nextAttemptEpochSeconds
                if($nowSeconds -lt $nextAttempt){
                    if(-not $dependencyOptional){$anyFailure=$true; $dependenciesHealthy=$false}
                    [void]$results.Add([pscustomobject]@{
                        Name=$dependencyName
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
                try{
                    $dependencyLaunch=Get-ServiceSupervisionDependencyLaunchMetadata -Name $dependencyName -Config $config -Adapters $Adapters
                    $precheckedOutcome=$null
                    if($null -ne $dependencyLaunch){
                        $dependencyAttemptPath=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name $dependencyName
                        $dependencyAttemptExists=Test-Path -LiteralPath $dependencyAttemptPath -PathType Leaf
                        if($dependencyAttemptExists -and -not [bool]$dependencyLaunch.Adoptable){
                            $checkError=$null
                            try{
                                $checkOutcome=& $invokeDependency $definition $config.DeploymentRoot $true
                                if($null -ne $checkOutcome){
                                    $checkStatus=[string](Get-RecoveryField $checkOutcome 'Status')
                                    if([string]::IsNullOrWhiteSpace($checkStatus)){$checkStatus='Adopted'}
                                    $checkHealthyRaw=Get-RecoveryField $checkOutcome 'Healthy'
                                    $checkHealthy=$true
                                    if($null -ne $checkHealthyRaw){$checkHealthy=[bool]$checkHealthyRaw}
                                    if($checkHealthy -and @('Failed','Blocked','Cooldown','Paused') -notcontains $checkStatus){
                                        $ownerOk=$true
                                        $checkedPidRaw=Get-RecoveryField $checkOutcome 'ProcessId'
                                        if($null -ne $checkedPidRaw){
                                            $getProcessOwner=Get-RecoveryAdapter $Adapters 'GetProcessOwner' ${function:Get-ServiceSupervisionNativeProcessOwner}
                                            $currentUser=Get-ServiceSupervisionCurrentUserId -Adapters $Adapters
                                            $owner=''
                                            try{$owner=[string](& $getProcessOwner ([int]$checkedPidRaw))}catch{$owner=''}
                                            if([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($currentUser) -or -not (Test-RecoveryUserIdEqual $owner $currentUser)){
                                                $ownerOk=$false
                                                $checkError=("$dependencyName listener owner $([int]$checkedPidRaw) belongs to another user or ownership cannot be verified; preserving existing process")
                                            }
                                        }
                                        if($ownerOk){
                                            $precheckedOutcome=$checkOutcome
                                            Remove-ServiceSupervisionLaunchAttempt -Config $config -Name $dependencyName
                                            & $log ($dependencyName+' verified healthy after interrupted launch attempt; cleared attempt record')
                                        }
                                    }else{
                                        $checkError='dependency check not healthy: '+$checkStatus
                                    }
                                }else{
                                    $checkError='dependency check returned no result'
                                }
                            }catch{$checkError=[string]$_.Exception.Message}
                        }
                        if($null -eq $precheckedOutcome -and $dependencyAttemptExists){
                            Invoke-ServiceSupervisionAttemptRecovery -Config $config -Service ([pscustomobject]@{ Name=$dependencyName; PidFile=$dependencyLaunch.PidFile }) -ExpectedPath ([string]$dependencyLaunch.ExpectedPath) -LaunchArguments ([string]$dependencyLaunch.LaunchArguments) -RequiredTokens @($dependencyLaunch.RequiredTokens) -Matcher $dependencyLaunch.Matcher -Adoptable ([bool]$dependencyLaunch.Adoptable) -RefuseReason ([string]$dependencyLaunch.RefuseReason) -IgnoreOutOfWindowMatches $true -FindProcesses $findProcesses -GetProcessStartIdentity $getProcessStartIdentity -Log $log -Adapters $Adapters
                        }
                        if($null -eq $precheckedOutcome){
                            $null=Write-ServiceSupervisionLaunchAttempt -Config $config -Name $dependencyName -ExpectedPath ([string]$dependencyLaunch.ExpectedPath) -LaunchArguments ([string]$dependencyLaunch.LaunchArguments) -LegacyArguments ''
                        }
                    }
                    if($null -ne $precheckedOutcome){
                        $outcome=$precheckedOutcome
                    }else{
                        $outcome=& $invokeDependency $definition $config.DeploymentRoot
                        Remove-ServiceSupervisionLaunchAttempt -Config $config -Name $dependencyName
                    }
                    if($null -eq $outcome){throw 'dependency returned no result'}
                    $outcomeStatus=[string](Get-RecoveryField $outcome 'Status')
                    if([string]::IsNullOrWhiteSpace($outcomeStatus)){$outcomeStatus='Adopted'}
                    $outcomeHealthyRaw=Get-RecoveryField $outcome 'Healthy'
                    $outcomeHealthy=$true
                    if($null -ne $outcomeHealthyRaw){$outcomeHealthy=[bool]$outcomeHealthyRaw}
                    if(-not $outcomeHealthy -or @('Failed','Blocked','Cooldown','Paused') -contains $outcomeStatus){
                        throw ("dependency unavailable: "+$outcomeStatus)
                    }
                    $hadFailure=([int]$dependencyState.failures -gt 0 -or [int64]$dependencyState.nextAttemptEpochSeconds -gt 0 -or $null -ne $dependencyState.outage)
                    $resultStatus=$outcomeStatus
                    if($null -ne $dependencyState.outage){
                        $outageReason=[string]$dependencyState.outage.reason
                        $duration=[int64]$nowSeconds-[int64]$dependencyState.outage.startedAtEpochSeconds
                        if($duration -lt 0){$duration=[int64]0}
                        $null=Set-ServiceSupervisionRecovery -State $state -Entry $dependencyState -Service $dependencyName -NowSeconds $nowSeconds -RecoveryStatus $outcomeStatus
                        & $log ($dependencyName+' recovered after '+$duration+'s: '+$outageReason)
                        $stateChanged=$true
                        $anyRecovery=$true
                    }
                    if($hadFailure -and @('Adopted','Started','Recovered') -contains $outcomeStatus){$resultStatus='Recovered'}
                    if([int]$dependencyState.failures -ne 0 -or [int64]$dependencyState.nextAttemptEpochSeconds -ne 0 -or $null -ne $dependencyState.probation){
                        $dependencyState.failures=0
                        $dependencyState.nextAttemptEpochSeconds=[int64]0
                        $dependencyState.probation=$null
                        $stateChanged=$true
                    }
                    $depStarted=[bool](Get-RecoveryField $outcome 'Started')
                    $depRecovered=[bool](Get-RecoveryField $outcome 'Recovered')
                    if($depStarted -or $depRecovered -or $hadFailure){$anyRecovery=$true}
                    $depAttempts=0
                    $attemptsRaw=Get-RecoveryField $outcome 'Attempts'
                    if($null -ne $attemptsRaw){$depAttempts=[int]$attemptsRaw}
                    [void]$results.Add([pscustomobject]@{
                        Name=$dependencyName
                        Status=$resultStatus
                        ProcessId=(Get-RecoveryField $outcome 'ProcessId')
                        Started=$depStarted
                        Healthy=$true
                        PidRepaired=[bool](Get-RecoveryField $outcome 'PidRepaired')
                        Recovered=($depRecovered -or $hadFailure)
                        Attempts=$depAttempts
                        Error=$null
                        CooldownUntilEpochSeconds=$null
                    })
                }catch{
                    $errorMessage=ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$_.Exception.Message)
                    $failures=[int]$dependencyState.failures+1
                    $backoff=Get-ServiceSupervisionBackoffSeconds -Failures $failures -BaseCooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds
                    if($earlyBoot){$backoff=[int]$CooldownSeconds}
                    $until=[int64]$nowSeconds+[int64]$backoff
                    $dependencyState.failures=$failures
                    $dependencyState.nextAttemptEpochSeconds=$until
                    $dependencyState.probation=$null
                    $null=Set-ServiceSupervisionOutage -State $state -Entry $dependencyState -Service $dependencyName -NowSeconds $nowSeconds -Reason $errorMessage
                    $stateChanged=$true
                    if(-not $dependencyOptional){$anyFailure=$true; $dependenciesHealthy=$false}
                    & $log ($dependencyName+' supervision failed: '+$errorMessage+'; backoff '+$backoff+'s.')
                    [void]$results.Add([pscustomobject]@{
                        Name=$dependencyName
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
            $disabledWebChatPresent=$false
            if(-not $webChatEnabled){
                $disabledArgs=[string]$config.WebChatArguments
                $disabledMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $disabledArgs }).GetNewClosure()
                $disabledCandidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
                $disabledMatches=@(Get-RecoveryMatchingProcesses -Candidates $disabledCandidates -ExpectedPath $config.NodePath -RequiredTokens @($disabledArgs) -Matcher $disabledMatcher)
                if($disabledMatches.Count -gt 0){$disabledWebChatPresent=$true}
            }
            if($disabledWebChatPresent -and -not (& $testPause $config.PauseFile)){
                try{
                    $disabledStop=Stop-RecoveryDisabledWebChat -DeploymentRoot $config.DeploymentRoot -PidFile $config.WebChatPidFile -Port ([int]$config.WebChatPort) -Adapters $Adapters
                    if($disabledStop.Status -eq 'Stopped'){
                        & $log ('web-chat stopped while disabled (PID '+[int]$disabledStop.ProcessId+').')
                        [void]$results.Add([pscustomobject]@{
                            Name='web-chat'
                            Status='Stopped'
                            ProcessId=[int]$disabledStop.ProcessId
                            Started=$false
                            Healthy=$false
                            PidRepaired=$false
                            Recovered=$false
                            Attempts=0
                            Error=$null
                            CooldownUntilEpochSeconds=$null
                        })
                    }elseif($disabledStop.Status -eq 'Preserved'){
                        & $log ('web-chat not stopped while disabled: '+[string]$disabledStop.Detail)
                        [void]$results.Add([pscustomobject]@{
                            Name='web-chat'
                            Status='Preserved'
                            ProcessId=$disabledStop.ProcessId
                            Started=$false
                            Healthy=$false
                            PidRepaired=$false
                            Recovered=$false
                            Attempts=0
                            Error=[string]$disabledStop.Detail
                            CooldownUntilEpochSeconds=$null
                        })
                    }
                }catch{
                    $disabledError=ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$_.Exception.Message)
                    & $log ('web-chat disabled stop failed: '+$disabledError)
                    [void]$results.Add([pscustomobject]@{
                        Name='web-chat'
                        Status='Failed'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error=$disabledError
                        CooldownUntilEpochSeconds=$null
                    })
                }
            }
            foreach($service in $definitions){
                $serviceOptional=[bool](Get-RecoveryField $service 'Optional')
                $serviceExpectedPath=[string](Get-RecoveryField $service 'ExpectedPath')
                if([string]::IsNullOrWhiteSpace($serviceExpectedPath)){$serviceExpectedPath=$config.NodePath}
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
                if(-not $dependenciesHealthy){
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status='Blocked'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error='Dependencies unhealthy; start blocked'
                        CooldownUntilEpochSeconds=$null
                    })
                    continue
                }
                $serviceState=Get-ServiceSupervisionServiceState -State $state -Name ([string]$service.Name)
                $nextAttempt=[int64]$serviceState.nextAttemptEpochSeconds
                if($nowSeconds -lt $nextAttempt){
                    if(-not $serviceOptional){$anyFailure=$true}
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
                if($null -ne $serviceState.probation){
                    $probation=$serviceState.probation
                    $probationHealth=$null
                    try{
                        $probationHealth=Test-ServiceSupervisionProbationHealth -Service $service -ExpectedPath $serviceExpectedPath -Probation $probation -ApiProbeUrl $config.ApiProbeUrl -Adapters $Adapters
                    }catch{
                        $probationHealth=[pscustomobject]@{ Healthy=$false; Detail=[string]$_.Exception.Message }
                    }
                    if($probationHealth.Healthy){
                        $elapsed=$nowSeconds-[int64]$probation.startedAtEpochSeconds
                        if($elapsed -ge $ProbationSeconds){
                            $hadFailure=([int]$serviceState.failures -gt 0 -or [int64]$serviceState.nextAttemptEpochSeconds -gt 0)
                            $serviceState.probation=$null
                            $serviceState.failures=0
                            $serviceState.nextAttemptEpochSeconds=[int64]0
                            $stateChanged=$true
                            if($hadFailure){$anyRecovery=$true}
                            if($null -ne $serviceState.outage){
                                $outageReason=[string]$serviceState.outage.reason
                                $duration=[int64]$nowSeconds-[int64]$serviceState.outage.startedAtEpochSeconds
                                if($duration -lt 0){$duration=[int64]0}
                                $null=Set-ServiceSupervisionRecovery -State $state -Entry $serviceState -Service $service.Name -NowSeconds $nowSeconds -RecoveryStatus 'Stable'
                                & $log ($service.Name+' recovered after '+$duration+'s: '+$outageReason)
                            }
                            & $log ($service.Name+' probation cleared (PID '+[int]$probation.processId+').')
                            [void]$results.Add([pscustomobject]@{
                                Name=$service.Name
                                Status='Stable'
                                ProcessId=[int]$probation.processId
                                Started=$false
                                Healthy=$true
                                PidRepaired=$false
                                Recovered=[bool]$hadFailure
                                Attempts=0
                                Error=$null
                                CooldownUntilEpochSeconds=$null
                            })
                        }else{
                            if(-not $serviceOptional){$anyProbation=$true}
                            [void]$results.Add([pscustomobject]@{
                                Name=$service.Name
                                Status='Probation'
                                ProcessId=[int]$probation.processId
                                Started=$false
                                Healthy=$true
                                PidRepaired=$false
                                Recovered=$false
                                Attempts=0
                                Error=$null
                                CooldownUntilEpochSeconds=$null
                            })
                        }
                        continue
                    }
                    $failures=[int]$serviceState.failures+1
                    $backoff=Get-ServiceSupervisionBackoffSeconds -Failures $failures -BaseCooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds
                    if($earlyBoot){$backoff=[int]$CooldownSeconds}
                    $until=[int64]$nowSeconds+[int64]$backoff
                    $serviceState.failures=$failures
                    $serviceState.nextAttemptEpochSeconds=$until
                    $serviceState.probation=$null
                    $stateChanged=$true
                    if(-not $serviceOptional){$anyFailure=$true}
                    $errorMessage='probation failed: '+[string]$probationHealth.Detail
                    $boundedError=ConvertTo-ServiceSupervisionBoundedReason -Reason $errorMessage
                    $null=Set-ServiceSupervisionOutage -State $state -Entry $serviceState -Service $service.Name -NowSeconds $nowSeconds -Reason $boundedError
                    & $log ($service.Name+' '+$boundedError+'; backoff '+$backoff+'s.')
                    [void]$results.Add([pscustomobject]@{
                        Name=$service.Name
                        Status='Failed'
                        ProcessId=$null
                        Started=$false
                        Healthy=$false
                        PidRepaired=$false
                        Recovered=$false
                        Attempts=0
                        Error=$boundedError
                        CooldownUntilEpochSeconds=$until
                    })
                    continue
                }
                $serviceCopy=$service
                $launchArguments=[string]$service.LaunchArguments
                $start=({ param() & $startProcess $serviceCopy }).GetNewClosure()
                $processMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $launchArguments }).GetNewClosure()
                $serviceParams=@{
                    Name=$service.Name
                    Port=[int]$service.Port
                    ExpectedPath=$serviceExpectedPath
                    RequiredTokens=@($launchArguments)
                    PidFile=$service.PidFile
                    Start=$start
                    StartupAttempts=[int]$service.StartupAttempts
                    StartupDelayMilliseconds=[int]$service.StartupDelayMilliseconds
                    ConsecutiveSuccesses=[int]$service.ConsecutiveSuccesses
                    Adapters=$Adapters
                    ProcessMatcher=$processMatcher
                    AllowedListenerAddresses=@($service.AllowedListenerAddresses)
                }
                if($service.UseProbe){
                    $probeUrl=$service.ProbeUrl
                    $serviceParams['Probe']=({ param() & $testApi $probeUrl }).GetNewClosure()
                }
                try{
                    if(-not $serviceOptional){
                        $ignoredConflicts=New-Object System.Collections.ArrayList
                        $conflict=Get-ServiceSupervisionProcessConflict -Service $service -ExpectedPath $serviceExpectedPath -FindProcesses $findProcesses -DeploymentRoot $config.DeploymentRoot -Ignored $ignoredConflicts
                        foreach($ignoredMessage in @($ignoredConflicts)){& $log ([string]$service.Name+' ignored unrelated process: '+[string]$ignoredMessage)}
                        if(-not [string]::IsNullOrEmpty([string]$conflict)){throw $conflict}
                    }
                    $serviceAttemptPath=Get-ServiceSupervisionLaunchAttemptFile -Config $config -Name ([string]$service.Name)
                    $serviceAttemptExists=Test-Path -LiteralPath $serviceAttemptPath -PathType Leaf
                    $precheckedOutcome=$null
                    if($serviceAttemptExists){
                        $checkParams=$serviceParams.Clone()
                        $checkParams['CheckOnly']=$true
                        $checkOutcome=$null
                        try{$checkOutcome=Start-RecoveryService @checkParams}catch{$checkOutcome=$null}
                        if($null -ne $checkOutcome){
                            $ownerOk=$true
                            $checkedPidRaw=Get-RecoveryField $checkOutcome 'ProcessId'
                            if($null -ne $checkedPidRaw){
                                $getProcessOwner=Get-RecoveryAdapter $Adapters 'GetProcessOwner' ${function:Get-ServiceSupervisionNativeProcessOwner}
                                $currentUser=Get-ServiceSupervisionCurrentUserId -Adapters $Adapters
                                $owner=''
                                try{$owner=[string](& $getProcessOwner ([int]$checkedPidRaw))}catch{$owner=''}
                                if([string]::IsNullOrWhiteSpace($owner) -or [string]::IsNullOrWhiteSpace($currentUser) -or -not (Test-RecoveryUserIdEqual $owner $currentUser)){$ownerOk=$false}
                            }
                            if(-not $ownerOk){
                                throw "$($service.Name) process $([int]$checkedPidRaw) belongs to another user or ownership cannot be verified; preserving existing process"
                            }
                            $null=Set-ServiceSupervisionLaunchAttemptAside -Config $config -Name ([string]$service.Name)
                            & $log ([string]$service.Name+' verified healthy process adopted; launch attempt record set aside')
                            $precheckedOutcome=$checkOutcome
                        }
                    }
                    if($null -ne $precheckedOutcome){
                        $outcome=$precheckedOutcome
                    }else{
                        if($serviceAttemptExists){
                            Invoke-ServiceSupervisionAttemptRecovery -Config $config -Service $service -ExpectedPath $serviceExpectedPath -LaunchArguments $launchArguments -NeverBlock -IgnoreOutOfWindowMatches $true -FindProcesses $findProcesses -GetProcessStartIdentity $getProcessStartIdentity -Log $log -Adapters $Adapters
                        }
                        $outcome=Start-RecoveryService @serviceParams
                        Remove-ServiceSupervisionLaunchAttempt -Config $config -Name ([string]$service.Name)
                    }
                    $hadFailure=([int]$serviceState.failures -gt 0 -or [int64]$serviceState.nextAttemptEpochSeconds -gt 0)
                    $launched=($outcome.Status -eq 'Started' -or $outcome.Status -eq 'Recovered')
                    if($launched -or ($outcome.Status -eq 'Adopted' -and $hadFailure)){
                        $startIdentity=[string](& $getProcessStartIdentity ([int]$outcome.ProcessId))
                        $serviceState.probation=[pscustomobject]@{
                            processId=[int]$outcome.ProcessId
                            startIdentity=$startIdentity
                            startedAtEpochSeconds=$nowSeconds
                        }
                        $serviceState.nextAttemptEpochSeconds=[int64]0
                        $stateChanged=$true
                        if(-not $serviceOptional){$anyProbation=$true}
                        if($launched){
                            & $log ($service.Name+' launched (PID '+[int]$outcome.ProcessId+'); probation '+$ProbationSeconds+'s.')
                        }else{
                            & $log ($service.Name+' observed healthy (PID '+[int]$outcome.ProcessId+'); probation '+$ProbationSeconds+'s.')
                        }
                        [void]$results.Add([pscustomobject]@{
                            Name=$service.Name
                            Status='Probation'
                            ProcessId=[int]$outcome.ProcessId
                            Started=[bool]$outcome.Started
                            Healthy=[bool]$outcome.Healthy
                            PidRepaired=[bool]$outcome.PidRepaired
                            Recovered=[bool]$outcome.Recovered
                            Attempts=[int]$outcome.Attempts
                            Error=$null
                            CooldownUntilEpochSeconds=$null
                        })
                    }else{
                        if($hadFailure){
                            $serviceState.failures=0
                            $serviceState.nextAttemptEpochSeconds=[int64]0
                            $stateChanged=$true
                        }
                        if($null -ne $serviceState.outage){
                            $outageReason=[string]$serviceState.outage.reason
                            $duration=[int64]$nowSeconds-[int64]$serviceState.outage.startedAtEpochSeconds
                            if($duration -lt 0){$duration=[int64]0}
                            $null=Set-ServiceSupervisionRecovery -State $state -Entry $serviceState -Service $service.Name -NowSeconds $nowSeconds -RecoveryStatus ([string]$outcome.Status)
                            & $log ($service.Name+' recovered after '+$duration+'s: '+$outageReason)
                            $stateChanged=$true
                            $anyRecovery=$true
                        }
                        if($outcome.Status -eq 'Started' -or $outcome.Status -eq 'Recovered'){
                            $anyRecovery=$true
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
                    }
                }catch{
                    $errorMessage=ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$_.Exception.Message)
                    $failures=[int]$serviceState.failures+1
                    $backoff=Get-ServiceSupervisionBackoffSeconds -Failures $failures -BaseCooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds
                    if($earlyBoot){$backoff=[int]$CooldownSeconds}
                    $until=[int64]$nowSeconds+[int64]$backoff
                    $serviceState.failures=$failures
                    $serviceState.nextAttemptEpochSeconds=$until
                    $serviceState.probation=$null
                    $stateChanged=$true
                    if(-not $serviceOptional){$anyFailure=$true}
                    $null=Set-ServiceSupervisionOutage -State $state -Entry $serviceState -Service $service.Name -NowSeconds $nowSeconds -Reason $errorMessage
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
            elseif($anyProbation){$status='Probation'}
            elseif($anyRecovery){$status='Recovered'}
            if($status -eq 'Ready' -and -not $anyFailure -and -not $anyPaused -and -not $anyProbation){
                $fastEligible=$true
                foreach($resultItem in @($results)){
                    if($null -eq $resultItem -or -not [bool](Get-RecoveryField $resultItem 'Healthy')){$fastEligible=$false;break}
                    if([bool](Get-RecoveryField $resultItem 'Started') -or [bool](Get-RecoveryField $resultItem 'Recovered') -or [bool](Get-RecoveryField $resultItem 'PidRepaired')){$fastEligible=$false;break}
                    $resultStatus=[string](Get-RecoveryField $resultItem 'Status')
                    if(@('Adopted','Stable','Healthy') -notcontains $resultStatus){$fastEligible=$false;break}
                }
                if($fastEligible){
                    foreach($stateEntry in @($state.services.Values)){
                        if($null -eq $stateEntry){continue}
                        if([int]$stateEntry.failures -gt 0 -or [int64]$stateEntry.nextAttemptEpochSeconds -ne 0 -or $null -ne $stateEntry.probation -or $null -ne $stateEntry.outage){$fastEligible=$false;break}
                    }
                }
                if($fastEligible){
                    $null=Write-ServiceSupervisionFastState -DeploymentRoot $config.DeploymentRoot -Config $config -Manifest $deployment.Manifest -DependencyDefinitions $dependencyDefinitions -ServiceDefinitions $definitions -Results $results -Adapters $Adapters
                }
            }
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

function Invoke-ServiceSupervisionTransition {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [hashtable]$Adapters=@{}
    )
    if($StartupLockTimeoutMilliseconds -lt 0 -or $StartupLockTimeoutMilliseconds -gt 60000){throw 'StartupLockTimeoutMilliseconds must be between 0 and 60000'}
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $deployment=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $Adapters
    $root=$deployment.DeploymentRoot
    $config=$deployment.Configuration
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $supervisorLock=& $enterLock 'ServiceSupervision' 30000
    if($null -eq $supervisorLock){throw 'Service supervision is busy; transition was not started'}
    try{
        $startupLock=& $enterLock 'startup' $StartupLockTimeoutMilliseconds
        if($null -eq $startupLock){throw 'Another Media Manager startup is in progress; transition was not started'}
        try{
            $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
            $candidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
            $retired=@()
            $roles=@(
                [pscustomobject]@{ Name='api'; LegacyArguments=$config.ApiLegacyArguments; PidFile=$config.ApiPidFile },
                [pscustomobject]@{ Name='worker'; LegacyArguments=$config.WorkerLegacyArguments; PidFile=$config.WorkerPidFile },
                [pscustomobject]@{ Name='web-chat'; LegacyArguments=$config.WebChatLegacyArguments; PidFile=$config.WebChatPidFile }
            )
            foreach($role in $roles){
                $legacyArguments=[string]$role.LegacyArguments
                $matcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $legacyArguments }).GetNewClosure()
                $processIds=@()
                foreach($candidate in $candidates){
                    $candidatePath=[string](Get-RecoveryField $candidate 'Path')
                    if([string]::IsNullOrWhiteSpace($candidatePath)){$candidatePath=[string](Get-RecoveryField $candidate 'ExecutablePath')}
                    if(-not (Test-RecoveryPathEqual $candidatePath $config.NodePath)){continue}
                    $commandLine=[string](Get-RecoveryField $candidate 'CommandLine')
                    if(-not (Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $legacyArguments)){continue}
                    $candidateId=[int](Get-RecoveryField $candidate 'Id')
                    if($processIds -notcontains $candidateId){$processIds+=$candidateId}
                }
                foreach($processId in $processIds){
                    $stop=Stop-RecoveryService -ProcessId $processId -PidFile $role.PidFile -ExpectedPath $config.NodePath -RequiredTokens @($legacyArguments) -Adapters $Adapters -Matcher $matcher
                    if(-not $stop.Gone -or $stop.Preserved){
                        throw "Legacy $($role.Name) process $processId could not be stopped safely; preserving existing process"
                    }
                    $retired+=[pscustomobject]@{ Role=[string]$role.Name; ProcessId=[int]$processId; Status='Retired' }
                }
            }
            $status='NotRequired'
            if($retired.Count -gt 0){$status='Retired'}
            return [pscustomobject]@{
                Status=$status
                DeploymentRoot=$root
                Retired=@($retired)
            }
        }finally{
            & $exitLock $startupLock
        }
    }finally{
        & $exitLock $supervisorLock
    }
}

function Get-ServiceSupervisionStopManagedRole {
    param(
        [Parameter(Mandatory=$true)][string]$RoleName,
        [Parameter(Mandatory=$true)][string]$LaunchArguments,
        [Parameter(Mandatory=$true)][string]$LegacyArguments,
        [Parameter(Mandatory=$true)][string]$PidFile,
        [Parameter(Mandatory=$true)][string]$EntryPath,
        [Parameter(Mandatory=$true)][string]$NodePath,
        $Candidates,
        [Parameter(Mandatory=$true)][scriptblock]$GetProcess
    )
    $verified=@()
    $conflicts=@()
    $seen=@{}
    foreach($candidate in @($Candidates | Where-Object { $null -ne $_ })){
        $candidatePath=[string](Get-RecoveryField $candidate 'Path')
        if([string]::IsNullOrWhiteSpace($candidatePath)){$candidatePath=[string](Get-RecoveryField $candidate 'ExecutablePath')}
        $commandLine=[string](Get-RecoveryField $candidate 'CommandLine')
        $candidateId=[int](Get-RecoveryField $candidate 'Id')
        $sameExecutable=(Test-RecoveryPathEqual $candidatePath $NodePath)
        if($sameExecutable -and (Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LaunchArguments)){
            if(-not $seen.ContainsKey($candidateId)){$seen[$candidateId]=$true; $verified+=$candidate}
            continue
        }
        if($sameExecutable -and (Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LegacyArguments)){continue}
        $tokens=@(Get-RecoveryCommandLineTokens -Text $commandLine)
        $hasRole=$false
        $hasOwnEntry=$false
        foreach($token in $tokens){
            $value=[string]$token
            if($value -ieq $RoleName){$hasRole=$true}
            if(Test-RecoveryPathEqual $value $EntryPath){$hasOwnEntry=$true}
        }
        if($hasRole -and $hasOwnEntry){
            if(-not $sameExecutable){$conflicts+=[pscustomobject]@{ Id=$candidateId; Reason='process runs this deployment entry with a different executable' }}
            elseif(-not (Test-RecoveryCommandLineSuffix -CommandLine $commandLine -Suffix $LaunchArguments)){$conflicts+=[pscustomobject]@{ Id=$candidateId; Reason='process has ambiguous deployment arguments' }}
        }
    }
    $ownershipStatus='Missing'
    $pidInfo=Read-RecoveryPidFile -Path $PidFile
    if($pidInfo.Exists){
        if(-not $pidInfo.Valid){$ownershipStatus='Invalid'}
        else{
            $recordedId=[int]$pidInfo.Value
            $recordedProcess=& $GetProcess $recordedId
            if($null -eq $recordedProcess){$ownershipStatus='Stale'}
            else{
                $recordedPath=[string](Get-RecoveryField $recordedProcess 'Path')
                if([string]::IsNullOrWhiteSpace($recordedPath)){$recordedPath=[string](Get-RecoveryField $recordedProcess 'ExecutablePath')}
                $recordedCommand=[string](Get-RecoveryField $recordedProcess 'CommandLine')
                if((Test-RecoveryPathEqual $recordedPath $NodePath) -and (Test-RecoveryCommandLineSuffix -CommandLine $recordedCommand -Suffix $LaunchArguments)){
                    $ownershipStatus='Recorded'
                }else{
                    $ownershipStatus='Stale'
                    if((Test-RecoveryPathEqual $recordedPath $NodePath) -and (Test-RecoveryCommandLineSuffix -CommandLine $recordedCommand -Suffix $LegacyArguments)){
                        $conflicts+=[pscustomobject]@{ Id=$recordedId; Reason='recorded PID is a legacy relative-entry process that cannot be proven for this deployment root' }
                    }
                }
            }
        }
    }
    return [pscustomobject]@{ Verified=@($verified); Conflicts=@($conflicts); OwnershipStatus=$ownershipStatus }
}

function Clear-ServiceSupervisionManagedState {
    param(
        [Parameter(Mandatory=$true)][string]$StateFile,
        [hashtable]$Adapters=@{}
    )
    $readState=Get-RecoveryAdapter $Adapters 'ReadState' {
        param($path)
        if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
        try{return [IO.File]::ReadAllText($path)}catch{return $null}
    }
    $writeState=Get-RecoveryAdapter $Adapters 'WriteState' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
    $raw=& $readState $StateFile
    if([string]::IsNullOrWhiteSpace([string]$raw)){return $false}
    $state=ConvertFrom-ServiceSupervisionState -Json ([string]$raw)
    $changed=$false
    foreach($name in @($state.services.Keys)){
        $entry=$state.services[$name]
        if($null -eq $entry){continue}
        if($null -ne $entry.probation -or [int]$entry.failures -ne 0 -or [int64]$entry.nextAttemptEpochSeconds -ne 0 -or $null -ne $entry.outage){
            $entry.probation=$null
            $entry.failures=0
            $entry.nextAttemptEpochSeconds=[int64]0
            $entry.outage=$null
            $changed=$true
        }
    }
    if(-not $changed){return $false}
    $state.updatedAtEpochSeconds=Get-ServiceSupervisionUtcUnixSeconds
    $json=ConvertTo-ServiceSupervisionStateJson -State $state
    & $writeState $StateFile $json
    return $true
}

function Set-ServiceSupervisionStoppedMarker {
    param(
        [Parameter(Mandatory=$true)]$Config,
        [string]$Reason='manual stop',
        [hashtable]$Adapters=@{}
    )
    try{
        $document=[pscustomobject][ordered]@{
            schema='media-manager-service-supervision-stopped-v1'
            stoppedAtEpochSeconds=(Get-ServiceSupervisionUtcUnixSeconds)
            reason=(ConvertTo-ServiceSupervisionBoundedReason -Reason $Reason)
        }
        $json=ConvertTo-Json -InputObject $document -Compress
        $write=Get-RecoveryAdapter $Adapters 'WriteStopped' { param($path,$content) Write-ServiceSupervisionTextFile -Path $path -Text $content }
        & $write $Config.StoppedFile $json
        return $true
    }catch{return $false}
}

function Invoke-ServiceSupervisionStopManaged {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$GracefulStopTimeoutMilliseconds=3000,
        [hashtable]$Adapters=@{}
    )
    if($StartupLockTimeoutMilliseconds -lt 0 -or $StartupLockTimeoutMilliseconds -gt 60000){throw 'StartupLockTimeoutMilliseconds must be between 0 and 60000'}
    if($GracefulStopTimeoutMilliseconds -lt 0 -or $GracefulStopTimeoutMilliseconds -gt 60000){throw 'GracefulStopTimeoutMilliseconds must be between 0 and 60000'}
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    if(-not (& $testPause $config.PauseFile)){throw 'Service supervision is not paused; run -Pause before -StopManaged'}
    $deployment=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $Adapters
    $root=$deployment.DeploymentRoot
    $config=$deployment.Configuration
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $supervisorLock=& $enterLock 'ServiceSupervision' 30000
    if($null -eq $supervisorLock){throw 'Service supervision is busy; stop was not started'}
    try{
        $startupLock=& $enterLock 'startup' $StartupLockTimeoutMilliseconds
        if($null -eq $startupLock){throw 'Another Media Manager startup is in progress; stop was not started'}
        try{
            $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
            $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
            $getStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-RecoveryNativeProcessStartIdentity}
            $candidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
            $stopped=@()
            $ownership=@()
            $roles=@(
                [pscustomobject]@{ Name='api'; LaunchArguments=$config.ApiArguments; LegacyArguments=$config.ApiLegacyArguments; PidFile=$config.ApiPidFile },
                [pscustomobject]@{ Name='worker'; LaunchArguments=$config.WorkerArguments; LegacyArguments=$config.WorkerLegacyArguments; PidFile=$config.WorkerPidFile },
                [pscustomobject]@{ Name='web-chat'; LaunchArguments=$config.WebChatArguments; LegacyArguments=$config.WebChatLegacyArguments; PidFile=$config.WebChatPidFile }
            )
            $plans=@()
            foreach($role in $roles){
                $plan=Get-ServiceSupervisionStopManagedRole -RoleName $role.Name -LaunchArguments $role.LaunchArguments -LegacyArguments $role.LegacyArguments -PidFile $role.PidFile -EntryPath $config.EntryPath -NodePath $config.NodePath -Candidates $candidates -GetProcess $getProcess
                $ownership+=[pscustomobject]@{ Role=[string]$role.Name; Status=[string]$plan.OwnershipStatus }
                if($plan.Conflicts.Count -gt 0){
                    $messages=@($plan.Conflicts | ForEach-Object { "process $($_.Id): $($_.Reason)" })
                    throw ("Cannot safely identify $($role.Name) process for ${root}: "+($messages -join '; ')+'; preserving existing processes')
                }
                $plans+=[pscustomobject]@{ Role=$role; Plan=$plan }
            }
            foreach($entry in $plans){
                $role=$entry.Role
                $plan=$entry.Plan
                $launchArguments=[string]$role.LaunchArguments
                $matcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $launchArguments }).GetNewClosure()
                foreach($candidate in @($plan.Verified)){
                    $processId=[int](Get-RecoveryField $candidate 'Id')
                    $startIdentity=[string](& $getStartIdentity $processId)
                    if([string]::IsNullOrWhiteSpace($startIdentity)){
                        throw "Cannot verify start time for $($role.Name) process $processId; preserving existing process"
                    }
                    $stop=Stop-RecoveryVerifiedProcessTree -ProcessId $processId -PidFile $role.PidFile -ExpectedPath $config.NodePath -RequiredTokens @($launchArguments) -ExpectedStartIdentity $startIdentity -Adapters $Adapters -GracefulTimeoutMilliseconds $GracefulStopTimeoutMilliseconds -Matcher $matcher
                    if($stop.Preserved -or -not $stop.Gone){
                        throw "$($role.Name) process $processId could not be stopped safely: $($stop.Detail); preserving existing process"
                    }
                    if($stop.Stopped){
                        $stopped+=[pscustomobject]@{ Role=[string]$role.Name; ProcessId=$processId; StartIdentity=$startIdentity; Ownership=[string]$plan.OwnershipStatus }
                    }
                }
            }
            $stateCleared=Clear-ServiceSupervisionManagedState -StateFile $config.StateFile -Adapters $Adapters
            $null=Set-ServiceSupervisionStoppedMarker -Config $config -Reason 'manual stop' -Adapters $Adapters
            $status='NotRunning'
            if($stopped.Count -gt 0){$status='Stopped'}
            return [pscustomobject]@{
                Status=$status
                DeploymentRoot=$root
                Stopped=@($stopped)
                Preserved=@()
                Ownership=@($ownership)
                StateCleared=$stateCleared
            }
        }finally{
            & $exitLock $startupLock
        }
    }finally{
        & $exitLock $supervisorLock
    }
}

function Invoke-ServiceSupervisionCheckStart {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [string]$StoppingDeploymentRoot='',
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60,
        [hashtable]$Adapters=@{}
    )
    if([string]::IsNullOrWhiteSpace($DeploymentRoot)){throw 'DeploymentRoot is required'}
    Assert-ServiceSupervisionCycleSettings -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
    $root=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot -Adapters $Adapters
    $config=Get-ServiceSupervisionConfiguration -DeploymentRoot $root
    $checks=New-Object System.Collections.ArrayList
    $failures=New-Object System.Collections.ArrayList
    $ignored=New-Object System.Collections.ArrayList
    $addCheck={ param($name,$ok,$detail) [void]$checks.Add([pscustomobject]@{ Name=[string]$name; Ok=[bool]$ok; Detail=[string]$detail }); if(-not $ok){[void]$failures.Add([string]$name+': '+[string]$detail)} }.GetNewClosure()
    $enterLock=Get-RecoveryAdapter $Adapters 'EnterLock' { param($name,$timeout) Enter-RecoveryLock -Name $name -TimeoutMilliseconds $timeout }
    $exitLock=Get-RecoveryAdapter $Adapters 'ExitLock' { param($mutex) Exit-RecoveryLock -Mutex $mutex }
    $testPause=Get-RecoveryAdapter $Adapters 'TestPause' { param($path) Test-Path -LiteralPath $path -PathType Leaf }
    $supervisorLock=& $enterLock 'ServiceSupervision' 0
    if($null -eq $supervisorLock){
        & $addCheck 'lock' $false 'Service supervision is busy'
        return [pscustomobject]@{ Status='Blocked'; Checks=@($checks.ToArray()); Failures=@($failures.ToArray()); Ignored=@(); DeploymentRoot=$root }
    }
    try{
        if(& $testPause $config.PauseFile){ & $addCheck 'pause' $false 'Service supervision is paused; -Run would return Paused without starting' }
        else{ & $addCheck 'pause' $true 'not paused' }
        $startupLock=& $enterLock 'startup' $StartupLockTimeoutMilliseconds
        if($null -eq $startupLock){ & $addCheck 'startup-lock' $false 'Another Media Manager startup is in progress' }
        else{
            try{
                try{
                    $deployment=Assert-ServiceSupervisionDeployment -DeploymentRoot $root -Adapters $Adapters
                    $root=$deployment.DeploymentRoot
                    $config=$deployment.Configuration
                    & $addCheck 'deployment' $true 'manifest and files verified'
                }catch{ & $addCheck 'deployment' $false ([string]$_.Exception.Message) }
                $verifyVolume=Get-RecoveryAdapter $Adapters 'VerifyVolume' {
                    param($rootPath)
                    if(Test-RecoveryRehearsalMode){return $true}
                    Push-Location -LiteralPath $rootPath
                    try{ & (Join-Path (Join-Path $rootPath 'scripts') 'volume.ps1') | Out-Null }finally{ Pop-Location }
                    return $true
                }
                $sleep=Get-RecoveryAdapter $Adapters 'Sleep' ${function:Invoke-RecoverySleep}
                $verifyAttempt={ param($attempt) & $verifyVolume $config.DeploymentRoot }.GetNewClosure()
                $volumeWait=Wait-RecoveryVolume -Verify $verifyAttempt -WaitSeconds $WaitForVolumeSeconds -IntervalSeconds 5 -Sleep $sleep
                if($volumeWait.Ready){ & $addCheck 'volume' $true 'storage volume verified' }
                else{ & $addCheck 'volume' $false ("Storage volume not verified after $WaitForVolumeSeconds seconds: "+[string]$volumeWait.Detail) }
                $readState=Get-RecoveryAdapter $Adapters 'ReadState' {
                    param($path)
                    if(!(Test-Path -LiteralPath $path -PathType Leaf)){return $null}
                    try{return [IO.File]::ReadAllText($path)}catch{return $null}
                }
                $nowUnix=Get-RecoveryAdapter $Adapters 'NowUnixSeconds' ${function:Get-ServiceSupervisionUtcUnixSeconds}
                $nowSeconds=[int64](& $nowUnix)
                $state=ConvertFrom-ServiceSupervisionState -Json ([string](& $readState $config.StateFile))
                $getDependencies=Get-RecoveryAdapter $Adapters 'GetDependencies' { param($rootPath) return @(Get-RecoveryManagedDependencyDefinitions -RepositoryRoot $rootPath -Adapters $Adapters) }
                $checkDependency=Get-RecoveryAdapter $Adapters 'CheckDependency' { param($definition,$rootPath) return (Invoke-RecoveryManagedDependency -Definition $definition -RepositoryRoot $rootPath -Adapters $Adapters -CheckOnly) }
                $dependencyDefinitions=@(& $getDependencies $config.DeploymentRoot | Where-Object { $null -ne $_ })
                $stateNames=@($dependencyDefinitions | ForEach-Object { [string](Get-RecoveryField $_ 'Name') }) + @('api','worker','web-chat')
                $stateGetProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
                $stateGetStartIdentity=Get-RecoveryAdapter $Adapters 'GetProcessStartIdentity' ${function:Get-ServiceSupervisionNativeProcessStartIdentity}
                if(-not [string]::IsNullOrWhiteSpace($StoppingDeploymentRoot)){
                    & $addCheck 'state' $true 'managed cooldown/outage/probation state will be cleared by -StopManaged before start'
                }else{
                    $stateProblems=@()
                    foreach($stateName in $stateNames){
                        $entry=Get-ServiceSupervisionServiceState -State $state -Name $stateName
                        if([int64]$entry.nextAttemptEpochSeconds -gt $nowSeconds){$stateProblems+=("$stateName cooldown until "+[string]$entry.nextAttemptEpochSeconds)}
                        if($null -ne $entry.outage){$stateProblems+=("$stateName outage: "+[string]$entry.outage.reason)}
                        if($null -ne $entry.probation){
                            $probationPid=[int]$entry.probation.processId
                            $probationProcess=& $stateGetProcess $probationPid
                            $probationStart=[string](& $stateGetStartIdentity $probationPid)
                            if($null -eq $probationProcess -or [string]::IsNullOrWhiteSpace($probationStart) -or $probationStart -cne [string]$entry.probation.startIdentity){$stateProblems+=("$stateName probation process $probationPid exited or changed identity")}
                        }
                    }
                    if($stateProblems.Count -eq 0){ & $addCheck 'state' $true 'no active cooldown or outage' }
                    else{ & $addCheck 'state' $false ($stateProblems -join '; ') }
                }
                foreach($definition in $dependencyDefinitions){
                    $dependencyName=[string](Get-RecoveryField $definition 'Name')
                    if([string]::IsNullOrWhiteSpace($dependencyName)){continue}
                    try{
                        $outcome=& $checkDependency $definition $config.DeploymentRoot
                        $outcomeStatus=[string](Get-RecoveryField $outcome 'Status')
                        if([string]::IsNullOrWhiteSpace($outcomeStatus)){$outcomeStatus='Adopted'}
                        & $addCheck ('dependency:'+$dependencyName) $true $outcomeStatus
                    }catch{ & $addCheck ('dependency:'+$dependencyName) $false ([string]$_.Exception.Message) }
                }
                $findProcesses=Get-RecoveryAdapter $Adapters 'FindProcesses' ${function:Get-RecoveryNativeCandidateProcesses}
                $getProcess=Get-RecoveryAdapter $Adapters 'GetProcess' ${function:Get-RecoveryNativeProcessInfo}
                $getListeners=Get-RecoveryAdapter $Adapters 'GetListeners' ${function:Get-RecoveryNativeListeners}
                $testApi=Get-RecoveryAdapter $Adapters 'TestApi' { param($url) return (Test-RecoveryHttpStatus -Url $url -AllowedStatusCodes @(200,401) -TimeoutSeconds 3) }
                $testWebChatSupported=Get-RecoveryAdapter $Adapters 'TestWebChatSupported' { param($rootPath) Test-RecoveryWebChatSupported -DeploymentRoot $rootPath }
                $webChatConfigured=[bool]$config.WebChatConfigured
                $webChatSupported=[bool](& $testWebChatSupported $config.DeploymentRoot)
                $stoppingRolePids=@{ api=@(); 'web-chat'=@() }
                if(-not [string]::IsNullOrWhiteSpace($StoppingDeploymentRoot)){
                    try{
                        $stoppingRoot=Get-RecoveryCanonicalPathOrFull $StoppingDeploymentRoot
                        $stoppingConfig=Get-ServiceSupervisionConfiguration -DeploymentRoot $stoppingRoot
                        $stoppingCandidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
                        foreach($stoppingRole in @(
                            [pscustomobject]@{ Name='api'; Arguments=[string]$stoppingConfig.ApiArguments },
                            [pscustomobject]@{ Name='web-chat'; Arguments=[string]$stoppingConfig.WebChatArguments }
                        )){
                            $stoppingPids=@()
                            foreach($stoppingCandidate in $stoppingCandidates){
                                $stoppingCommand=[string](Get-RecoveryField $stoppingCandidate 'CommandLine')
                                $stoppingInfo=Get-RecoveryCommandLineDeploymentInfo -CommandLine $stoppingCommand -Role $stoppingRole.Name -EntryPath ([string]$stoppingConfig.EntryPath)
                                if($stoppingInfo.HasRole -and $stoppingInfo.HasAnyEntry -and -not [string]::IsNullOrWhiteSpace([string]$stoppingInfo.Root) -and (Test-RecoveryPathEqual ([string]$stoppingInfo.Root) $stoppingRoot) -and (Test-RecoveryCommandLineSuffix -CommandLine $stoppingCommand -Suffix $stoppingRole.Arguments)){
                                    $stoppingPids+=[int](Get-RecoveryField $stoppingCandidate 'Id')
                                }
                            }
                            $stoppingRolePids[[string]$stoppingRole.Name]=$stoppingPids
                        }
                    }catch{
                        $stoppingRolePids=@{ api=@(); 'web-chat'=@() }
                    }
                }
                $services=@(
                    [pscustomobject]@{ Name='api'; Role='api'; Port=[int]$config.ApiPort; LaunchArguments=[string]$config.ApiArguments; LegacyArguments=[string]$config.ApiLegacyArguments; EntryPath=[string]$config.EntryPath; ProbeUrl=[string]$config.ApiProbeUrl; AllowedListenerAddresses=@('127.0.0.1','::1'); Label='API' },
                    [pscustomobject]@{ Name='worker'; Role='worker'; Port=0; LaunchArguments=[string]$config.WorkerArguments; LegacyArguments=[string]$config.WorkerLegacyArguments; EntryPath=[string]$config.EntryPath; ProbeUrl=$null; AllowedListenerAddresses=@('127.0.0.1','::1'); Label='worker' }
                )
                if($webChatConfigured -and $webChatSupported){
                    $services+=,[pscustomobject]@{ Name='web-chat'; Role='web-chat'; Port=[int]$config.WebChatPort; LaunchArguments=[string]$config.WebChatArguments; LegacyArguments=[string]$config.WebChatLegacyArguments; EntryPath=[string]$config.EntryPath; ProbeUrl=[string]$config.WebChatProbeUrl; AllowedListenerAddresses=@('127.0.0.1'); Label='web chat' }
                }elseif($webChatConfigured){
                    & $addCheck 'service:web-chat' $true 'snapshot has no web chat support; skipped'
                }else{
                    $webChatArgs=[string]$config.WebChatArguments
                    $webChatMatcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $webChatArgs }).GetNewClosure()
                    $webChatCandidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
                    $webChatOwn=@(Get-RecoveryMatchingProcesses -Candidates $webChatCandidates -ExpectedPath $config.NodePath -RequiredTokens @($webChatArgs) -Matcher $webChatMatcher)
                    if($webChatOwn.Count -gt 0){
                        $webChatIds=@($webChatOwn | ForEach-Object { [int](Get-RecoveryField $_ 'Id') })
                        & $addCheck 'service:web-chat' $false ("web chat process "+($webChatIds -join ', ')+" is still running while WEB_CHAT_ORIGIN is unset; -Run would stop verified processes")
                    }else{
                        & $addCheck 'service:web-chat' $true 'not configured (WEB_CHAT_ORIGIN unset); skipped'
                    }
                }
                foreach($service in $services){
                    $serviceName=[string]$service.Name
                    $serviceLabel=[string]$service.Label
                    $candidates=@(& $findProcesses $config.NodePath | Where-Object { $null -ne $_ })
                    $conflict=Get-RecoveryDeploymentRoleConflict -Candidates $candidates -ExpectedPath $config.NodePath -EntryPath $service.EntryPath -Role $service.Role -LaunchArguments $service.LaunchArguments -LegacyArguments $service.LegacyArguments -DeploymentRoot $config.DeploymentRoot -StoppingDeploymentRoot $StoppingDeploymentRoot -Ignored $ignored
                    if($null -ne $conflict){ & $addCheck ('service:'+$serviceName) $false ([string]$conflict.Message); continue }
                    $launchArguments=[string]$service.LaunchArguments
                    $matcher=({ param($Process) Test-RecoveryCommandLineSuffix -CommandLine ([string](Get-RecoveryField $Process 'CommandLine')) -Suffix $launchArguments }).GetNewClosure()
                    $own=@(Get-RecoveryMatchingProcesses -Candidates $candidates -ExpectedPath $config.NodePath -RequiredTokens @($launchArguments) -Matcher $matcher)
                    if($own.Count -gt 1){ & $addCheck ('service:'+$serviceName) $false ("duplicate managed processes ("+(@($own | ForEach-Object { [int](Get-RecoveryField $_ 'Id') }) -join ', ')+")"); continue }
                    if([int]$service.Port -gt 0){
                        $allowedAddresses=@($service.AllowedListenerAddresses | Where-Object { $null -ne $_ } | ForEach-Object { [string]$_ })
                        $stoppingPids=@($stoppingRolePids[$serviceName])
                        $listeners=@(& $getListeners $service.Port | Where-Object { $null -ne $_ })
                        $activeListeners=@($listeners | Where-Object { $stoppingPids -notcontains [int](Get-RecoveryField $_ 'OwningProcess') })
                        if($activeListeners.Count -gt 0){
                            $listenerStatus=Get-RecoveryListenerStatus -Listeners $activeListeners -AllowedAddresses $allowedAddresses
                            if(-not $listenerStatus.ValidLoopback -or $listenerStatus.OwnerIds.Count -ne 1){ & $addCheck ('service:'+$serviceName) $false ("$serviceLabel port $($service.Port) has an unverified or duplicate listener"); continue }
                            $ownerId=[int]$listenerStatus.OwnerIds[0]
                            $owner=& $getProcess $ownerId
                            $ownerMatches=($null -ne $owner -and (Test-RecoveryProcessIdentity -Process $owner -ExpectedPath $config.NodePath -RequiredTokens @($launchArguments) -Matcher $matcher))
                            if(-not $ownerMatches){ & $addCheck ('service:'+$serviceName) $false ("$serviceLabel port $($service.Port) is owned by another process ($ownerId)"); continue }
                            $probe={ param() & $testApi $service.ProbeUrl }.GetNewClosure()
                            $readiness=Test-RecoveryServiceReadiness -ExpectedProcessId $ownerId -ExpectedPath $config.NodePath -RequiredTokens @($launchArguments) -Port $service.Port -Probe $probe -GetListeners $getListeners -GetProcess $getProcess -RequireListener $true -AllowedListenerAddresses $allowedAddresses -Matcher $matcher
                            if($readiness.Status -ne 'Ready'){ & $addCheck ('service:'+$serviceName) $false ("existing $serviceLabel process $ownerId failed health check: "+[string]$readiness.Detail); continue }
                            & $addCheck ('service:'+$serviceName) $true ("adopted existing $serviceLabel process $ownerId")
                        }elseif($own.Count -eq 1){
                            & $addCheck ('service:'+$serviceName) $false ("$serviceLabel process "+[int](Get-RecoveryField $own[0] 'Id')+" exists but is not listening on port $($service.Port)")
                        }else{
                            & $addCheck ('service:'+$serviceName) $true ("$serviceLabel port $($service.Port) is free; $serviceLabel would start")
                        }
                    }else{
                        if($own.Count -eq 1){
                            $existingId=[int](Get-RecoveryField $own[0] 'Id')
                            $current=& $getProcess $existingId
                            if($null -eq $current -or -not (Test-RecoveryProcessIdentity -Process $current -ExpectedPath $config.NodePath -RequiredTokens @($launchArguments) -Matcher $matcher)){ & $addCheck ('service:'+$serviceName) $false ("existing $serviceLabel process $existingId failed identity check") }
                            else{ & $addCheck ('service:'+$serviceName) $true ("adopted existing $serviceLabel process $existingId") }
                        }else{ & $addCheck ('service:'+$serviceName) $true "$serviceLabel would start" }
                    }
                }
            }finally{ & $exitLock $startupLock }
        }
    }finally{ & $exitLock $supervisorLock }
    $status='Ready'
    if($failures.Count -gt 0){$status='Blocked'}
    return [pscustomobject]@{ Status=$status; Checks=@($checks.ToArray()); Failures=@($failures.ToArray()); Ignored=@($ignored.ToArray()); DeploymentRoot=$root }
}

function Resolve-ServiceSupervisionPinnedRoot {
    param(
        [Parameter(Mandatory=$true)][Alias('RepositoryRoot')][string]$DeploymentRoot,
        [hashtable]$Adapters=@{}
    )
    $resolve=Get-RecoveryAdapter $Adapters 'ResolvePinnedSnapshot' {
        param($rootPath)
        $requested=Get-RecoveryCanonicalPathOrFull $rootPath
        $resourceRoot=$requested
        try{$resourceRoot=Get-ServiceSupervisionResourceRoot -DeploymentRoot $requested}catch{$resourceRoot=$requested}
        $runtimeRoot=$null
        try{$runtimeRoot=Get-RecoveryVerifiedRuntimeRoot -RepositoryRoot $resourceRoot}catch{$runtimeRoot=$null}
        if([string]::IsNullOrWhiteSpace([string]$runtimeRoot) -or -not (Test-Path -LiteralPath $runtimeRoot -PathType Container)){return $requested}
        $manifestFiles=@(Get-ChildItem -LiteralPath $runtimeRoot -Filter 'service-supervision.deployment.*.json' -File -Force -ErrorAction SilentlyContinue)
        $entries=@()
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
            $pinnedAt=[int64]0
            $pinnedRaw=Get-RecoveryField $parsed 'pinnedAtEpochSeconds'
            if($null -ne $pinnedRaw){try{$pinnedAt=[int64]$pinnedRaw}catch{$pinnedAt=0}}
            $validated=$null
            $validationError=$null
            try{$validated=(Assert-ServiceSupervisionDeployment -DeploymentRoot $candidateCanonical -Adapters $Adapters -MetadataOnly).DeploymentRoot}catch{$validationError=[string]$_.Exception.Message}
            $entries+=[pscustomobject]@{ Root=$candidateCanonical; PinnedAt=$pinnedAt; IsSnapshot=$isSnapshot; Valid=($null -ne $validated -and -not [string]::IsNullOrWhiteSpace([string]$validated)); Error=$validationError }
        }
        $snapshots=@($entries | Where-Object { $_.IsSnapshot })
        if($snapshots.Count -gt 0){
            $maxPinned=($snapshots | Measure-Object -Property PinnedAt -Maximum).Maximum
            $newest=@($snapshots | Where-Object { [int64]$_.PinnedAt -eq [int64]$maxPinned })
            $invalid=@($newest | Where-Object { -not $_.Valid })
            if($invalid.Count -gt 0){
                $reason=[string]$invalid[0].Error
                if([string]::IsNullOrWhiteSpace($reason)){$reason='deployment verification failed'}
                throw ("Currently pinned snapshot is not verified: "+$invalid[0].Root+" ("+$reason+")")
            }
            $chosen=$newest | Sort-Object Root | Select-Object -First 1
            return [string]$chosen.Root
        }
        $rootEntries=@($entries | Where-Object { $_.IsRoot })
        if($rootEntries.Count -gt 0){
            $invalid=@($rootEntries | Where-Object { -not $_.Valid })
            if($invalid.Count -gt 0){
                $reason=[string]$invalid[0].Error
                if([string]::IsNullOrWhiteSpace($reason)){$reason='deployment verification failed'}
                throw ("Pinned root deployment is not verified: "+$invalid[0].Root+" ("+$reason+")")
            }
            return [string]$rootEntries[0].Root
        }
        return $requested
    }
    $resolved=[string](& $resolve $DeploymentRoot)
    if([string]::IsNullOrWhiteSpace($resolved)){throw 'Currently pinned deployment root is unavailable'}
    return $resolved
}

function Invoke-ServiceSupervisionHandover {
    param(
        [Parameter(Mandatory=$true)][string]$RequestedRoot,
        [Parameter(Mandatory=$true)][string]$PinnedRoot,
        [hashtable]$Options=@{},
        [hashtable]$Adapters=@{}
    )
    $target=Assert-ServiceSupervisionDeployment -DeploymentRoot $PinnedRoot -Adapters $Adapters
    $targetRoot=[string]$target.DeploymentRoot
    $targetConfig=$target.Configuration
    if(-not (Test-Path -LiteralPath $targetConfig.PowerShellPath -PathType Leaf)){throw "Pinned snapshot bundled PowerShell is missing: $($targetConfig.PowerShellPath)"}
    if(-not (Test-Path -LiteralPath $targetConfig.ScriptPath -PathType Leaf)){throw "Pinned snapshot supervisor script is missing: $($targetConfig.ScriptPath)"}
    $interval=Get-RecoveryField $Options 'IntervalMinutes'
    if($null -eq $interval){$interval=5}
    $waitVolume=Get-RecoveryField $Options 'WaitForVolumeSeconds'
    if($null -eq $waitVolume){$waitVolume=0}
    $cooldown=Get-RecoveryField $Options 'CooldownSeconds'
    if($null -eq $cooldown){$cooldown=120}
    $maxCooldown=Get-RecoveryField $Options 'MaxCooldownSeconds'
    if($null -eq $maxCooldown){$maxCooldown=1800}
    $lockTimeout=Get-RecoveryField $Options 'StartupLockTimeoutMilliseconds'
    if($null -eq $lockTimeout){$lockTimeout=1000}
    $probation=Get-RecoveryField $Options 'ProbationSeconds'
    if($null -eq $probation){$probation=60}
    $scheduled=$false
    $scheduledRaw=Get-RecoveryField $Options 'Scheduled'
    if($null -ne $scheduledRaw){$scheduled=[bool]$scheduledRaw}
    if($scheduled -and -not (Test-ServiceSupervisionScriptSupportsScheduled -ScriptPath $targetConfig.ScriptPath -Adapters $Adapters)){
        if(Test-ServiceSupervisionScriptSupportsManualStop -ScriptPath $targetConfig.ScriptPath -Adapters $Adapters){
            $scheduled=$false
        }else{
            throw "Pinned snapshot supervisor does not support -Scheduled or the manual-stop marker (older snapshot): $($targetConfig.ScriptPath). Uninstall the periodic supervision task with the new snapshot before rolling back to this snapshot."
        }
    }
    $arguments=@(
        '-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass',
        '-File',$targetConfig.ScriptPath,
        '-DeploymentRoot',$targetRoot,
        '-Run',
        '-IntervalMinutes',[string][int]$interval,
        '-WaitForVolumeSeconds',[string][int]$waitVolume,
        '-CooldownSeconds',[string][int]$cooldown,
        '-MaxCooldownSeconds',[string][int]$maxCooldown,
        '-StartupLockTimeoutMilliseconds',[string][int]$lockTimeout,
        '-ProbationSeconds',[string][int]$probation
    )
    if($scheduled){$arguments+='-Scheduled'}
    $invoke=Get-RecoveryAdapter $Adapters 'InvokePinnedSupervisor' {
        param($pwshPath,$scriptPath,$targetRootPath,$argumentList)
        & $pwshPath @argumentList
        $code=0
        if($null -ne $LASTEXITCODE){$code=[int]$LASTEXITCODE}
        return $code
    }
    $exitCode=[int](& $invoke $targetConfig.PowerShellPath $targetConfig.ScriptPath $targetRoot $arguments)
    return [pscustomobject]@{
        HandedOver=$true
        RequestedRoot=$RequestedRoot
        TargetRoot=$targetRoot
        PowerShellPath=$targetConfig.PowerShellPath
        ScriptPath=$targetConfig.ScriptPath
        Arguments=$arguments
        ExitCode=$exitCode
    }
}

function Invoke-ServiceSupervisionMain {
    param(
        [switch]$Install,
        [switch]$Uninstall,
        [switch]$Status,
        [switch]$Run,
        [switch]$Scheduled,
        [switch]$Pause,
        [switch]$Resume,
        [switch]$PinDeployment,
        [switch]$Transition,
        [switch]$StopManaged,
        [switch]$CheckStart,
        [string]$DeploymentRoot=$null,
        [string]$StoppingDeploymentRoot='',
        [int]$IntervalMinutes=5,
        [int]$WaitForVolumeSeconds=0,
        [int]$CooldownSeconds=120,
        [int]$MaxCooldownSeconds=1800,
        [int]$StartupLockTimeoutMilliseconds=1000,
        [int]$ProbationSeconds=60,
        [string]$TaskName='MediaManager.ServiceSupervision',
        [string]$PauseReason=''
    )
    if([string]::IsNullOrWhiteSpace($DeploymentRoot)){throw 'DeploymentRoot is required (for example -DeploymentRoot "C:\path\to\Media Manager").'}
    $actionCount=0
    foreach($flag in @($Install,$Uninstall,$Status,$Run,$Pause,$Resume,$PinDeployment,$Transition,$StopManaged,$CheckStart)){
        if([bool]$flag){$actionCount++}
    }
    if($actionCount -gt 1){throw 'Choose only one of -Install, -Uninstall, -Status, -Run, -Pause, -Resume, -PinDeployment, -Transition, -StopManaged or -CheckStart.'}
    if($actionCount -eq 0){$Status=$true}
    if($Status){
        $info=Get-ServiceSupervisionStatus -DeploymentRoot $DeploymentRoot -TaskName $TaskName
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
        Write-Output ("  DeploymentRoot: "+$info.DeploymentRoot)
        Write-Output ("  Paused: "+([string]$info.Paused)+" ("+$info.PauseFile+")")
        try{
            $stoppedConfig=Get-ServiceSupervisionConfiguration -DeploymentRoot $info.DeploymentRoot
            Write-Output ("  Stopped: "+([string](Test-Path -LiteralPath $stoppedConfig.StoppedFile -PathType Leaf))+" ("+$stoppedConfig.StoppedFile+")")
            foreach($attemptLine in @(Get-ServiceSupervisionAttemptStatusLines -Config $stoppedConfig)){Write-Output $attemptLine}
        }catch{}
        try{
            $statusConfig=Get-ServiceSupervisionConfiguration -DeploymentRoot $info.DeploymentRoot
            if(Test-Path -LiteralPath $statusConfig.LastRunFile -PathType Leaf){
                $lastRun=ConvertFrom-Json -InputObject ([IO.File]::ReadAllText($statusConfig.LastRunFile)) -ErrorAction Stop
                if($null -ne $lastRun){
                    Write-Output ("  LastRun: "+[string]$lastRun.status+" (exit "+[int]$lastRun.exitCode+", "+[int64]$lastRun.durationMilliseconds+" ms, "+[string]$lastRun.finishedAtEpochSeconds+")")
                    if(-not [string]::IsNullOrWhiteSpace([string]$lastRun.error)){Write-Output ("  LastRunError: "+[string]$lastRun.error)}
                }
            }
        }catch{}
        return
    }
    if($PinDeployment){
        $result=Register-ServiceSupervisionDeployment -DeploymentRoot $DeploymentRoot
        Write-Output ("Service supervision deployment pinned: "+$result.DeploymentRoot+" ("+$result.FileCount+" files, "+$result.CompiledFileCount+" compiled; "+$result.ManifestFile+")")
        return
    }
    if($Pause){
        $result=Set-ServiceSupervisionPause -DeploymentRoot $DeploymentRoot -Reason $PauseReason
        Write-Output ("Service supervision pause: "+$result.Status+" ("+$result.PauseFile+")")
        return
    }
    if($Resume){
        $result=Clear-ServiceSupervisionPause -DeploymentRoot $DeploymentRoot
        Write-Output ("Service supervision resume: "+$result.Status)
        return
    }
    if($Transition){
        $result=Invoke-ServiceSupervisionTransition -DeploymentRoot $DeploymentRoot -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
        $ids=@()
        foreach($item in @($result.Retired)){$ids+=([string]$item.Role+':'+[int]$item.ProcessId)}
        Write-Output ("Service supervision transition: "+$result.Status+" ("+($ids -join ', ')+")")
        return
    }
    if($StopManaged){
        $result=Invoke-ServiceSupervisionStopManaged -DeploymentRoot $DeploymentRoot -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds
        $ids=@()
        foreach($item in @($result.Stopped)){$ids+=([string]$item.Role+':'+[int]$item.ProcessId)}
        Write-Output ("Service supervision stop: "+$result.Status+" ("+($ids -join ', ')+")")
        return
    }
    if($Install){
        $result=Register-ServiceSupervisionTask -DeploymentRoot $DeploymentRoot -TaskName $TaskName -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
        Write-Output ("Service supervision task '"+$result.TaskName+"': "+$result.Status)
        return
    }
    if($Uninstall){
        $result=Unregister-ServiceSupervisionTask -DeploymentRoot $DeploymentRoot -TaskName $TaskName
        Write-Output ("Service supervision task '"+$TaskName+"': "+$result.Status)
        return
    }
    if($CheckStart){
        $result=Invoke-ServiceSupervisionCheckStart -DeploymentRoot $DeploymentRoot -StoppingDeploymentRoot $StoppingDeploymentRoot -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
        foreach($check in @($result.Checks)){
            $checkState='FAILED'
            if($check.Ok){$checkState='OK'}
            Write-Output ("  "+[string]$check.Name+': '+$checkState+' - '+[string]$check.Detail)
        }
        foreach($message in @($result.Ignored)){Write-Output ("  ignored: "+[string]$message)}
        Write-Output ("Service supervision start check: "+$result.Status+" ("+$result.DeploymentRoot+")")
        if($result.Status -ne 'Ready'){exit 1}
        return
    }
    if($Run){
        $runStartedAt=Get-ServiceSupervisionUtcUnixSeconds
        $runStopwatch=[Diagnostics.Stopwatch]::StartNew()
        $runRoot=$null
        try{$runRoot=Resolve-ServiceSupervisionDeploymentRoot -DeploymentRoot $DeploymentRoot}catch{$runRoot=$null}
        $runStatus='Error'
        $runExitCode=1
        $runError=$null
        try{
            Set-Location $DeploymentRoot
            $null=Set-ServiceSupervisionLowPriority
            $runHandled=$false
            if(-not [string]::IsNullOrWhiteSpace([string]$runRoot)){
                $runRuntime=Join-Path $runRoot '.runtime'
                $runPauseFile=Join-Path $runRuntime 'service-supervision.pause'
                $runStoppedFile=Join-Path $runRuntime 'service-supervision.stopped'
                if(-not $Scheduled -and (Test-Path -LiteralPath $runStoppedFile -PathType Leaf)){
                    Remove-Item -LiteralPath $runStoppedFile -Force
                }
                if(Test-Path -LiteralPath $runPauseFile -PathType Leaf){
                    $runStatus='Paused'
                    $runExitCode=0
                    $runHandled=$true
                    Write-Output 'Service supervision Paused: supervision pause marker is set'
                }elseif($Scheduled -and (Test-Path -LiteralPath $runStoppedFile -PathType Leaf)){
                    $runStatus='Stopped'
                    $runExitCode=0
                    $runHandled=$true
                    Write-Output 'Service supervision Stopped: manual stop marker is set'
                }
            }
            if(-not $runHandled){
                if(-not [string]::IsNullOrWhiteSpace([string]$runRoot)){
                    $pinnedRoot=Resolve-ServiceSupervisionPinnedRoot -DeploymentRoot $runRoot
                    if(-not (Test-RecoveryPathEqual $pinnedRoot $runRoot)){
                        $handover=Invoke-ServiceSupervisionHandover -RequestedRoot $runRoot -PinnedRoot $pinnedRoot -Options @{
                            IntervalMinutes=$IntervalMinutes
                            WaitForVolumeSeconds=$WaitForVolumeSeconds
                            CooldownSeconds=$CooldownSeconds
                            MaxCooldownSeconds=$MaxCooldownSeconds
                            StartupLockTimeoutMilliseconds=$StartupLockTimeoutMilliseconds
                            ProbationSeconds=$ProbationSeconds
                            Scheduled=$Scheduled.IsPresent
                        }
                        $runStopwatch.Stop()
                        if([int]$handover.ExitCode -eq 0){return}
                        exit ([int]$handover.ExitCode)
                    }
                }
                $result=Invoke-ServiceSupervision -DeploymentRoot $DeploymentRoot -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds
                $runStatus=[string]$result.Status
                if($result.Status -eq 'Degraded'){$runExitCode=1}else{$runExitCode=0}
                $parts=@()
                foreach($service in @($result.Services)){
                    $detail=[string]$service.Status
                    if($null -ne $service.ProcessId){$detail+=' (PID '+[int]$service.ProcessId+')'}
                    if($service.Status -eq 'Failed'){$detail+=': '+[string]$service.Error}
                    $parts+=([string]$service.Name+'='+$detail)
                }
                Write-Output ("Service supervision "+$result.Status+": "+($parts -join ', '))
            }
        }catch{
            $runStatus='Error'
            $runExitCode=1
            $runError=ConvertTo-ServiceSupervisionBoundedReason -Reason ([string]$_.Exception.Message)
            $runStopwatch.Stop()
            if(-not [string]::IsNullOrWhiteSpace([string]$runRoot)){
                $null=Write-ServiceSupervisionLastRunResult -DeploymentRoot $runRoot -Status $runStatus -ExitCode $runExitCode -Error $runError -StartedAtEpochSeconds $runStartedAt -DurationMilliseconds ([int64]$runStopwatch.ElapsedMilliseconds)
            }
            throw
        }
        $runStopwatch.Stop()
        if(-not [string]::IsNullOrWhiteSpace([string]$runRoot)){
            $null=Write-ServiceSupervisionLastRunResult -DeploymentRoot $runRoot -Status $runStatus -ExitCode $runExitCode -Error $runError -StartedAtEpochSeconds $runStartedAt -DurationMilliseconds ([int64]$runStopwatch.ElapsedMilliseconds)
        }
        if($runExitCode -ne 0){exit 1}
        return
    }
}

if($MyInvocation.InvocationName -ne '.'){
    Invoke-ServiceSupervisionMain -Install:$Install -Uninstall:$Uninstall -Status:$Status -Run:$Run -Scheduled:$Scheduled -Pause:$Pause -Resume:$Resume -PinDeployment:$PinDeployment -Transition:$Transition -StopManaged:$StopManaged -CheckStart:$CheckStart -DeploymentRoot $DeploymentRoot -StoppingDeploymentRoot $StoppingDeploymentRoot -IntervalMinutes $IntervalMinutes -WaitForVolumeSeconds $WaitForVolumeSeconds -CooldownSeconds $CooldownSeconds -MaxCooldownSeconds $MaxCooldownSeconds -StartupLockTimeoutMilliseconds $StartupLockTimeoutMilliseconds -ProbationSeconds $ProbationSeconds -TaskName $TaskName -PauseReason $PauseReason
}

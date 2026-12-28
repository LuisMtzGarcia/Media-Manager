# Run as a separate PowerShell 7 process. No existing database or library configuration is used.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string] $BundleRoot,
    [ValidateSet('Both', 'Komga', 'Jellyfin')][string] $Library = 'Both',
    [ValidateSet('Scan', 'Releases', 'Offers', 'Comics', 'Compendiums', 'Video', 'Manga', 'MangaPacks', 'MangaComic')][string] $Suite = 'Scan'
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$checkout = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
$BundleRoot = (Resolve-Path -LiteralPath $BundleRoot).Path
$tools = Join-Path $BundleRoot '.tools'
$check = Join-Path $BundleRoot 'scripts/volume.ps1'
$pwsh = Join-Path $tools 'pwsh/pwsh.exe'
$node = Join-Path $tools 'node-v24.24.0-win-x64/node.exe'
$processing = 'D:\MediaManager\Processing'
$excluded = @(8080, 15432, 16379, 18096, 25601, 9696)
if ($PSVersionTable.PSVersion.Major -lt 7 -or !$IsWindows) { throw 'Windows PowerShell 7 required' }
if ($checkout -eq $BundleRoot -or (Test-Path -LiteralPath "$checkout/.env") -or
    (Test-Path -LiteralPath "$checkout/.runtime/volume.json")) { throw 'Use an isolated checkout' }
if ($Suite -eq 'Video') {
    if ($Library -eq 'Komga') { throw 'Video tests require Jellyfin' }
    $Library = 'Jellyfin'
    $dbTemp = (Resolve-Path -LiteralPath $env:TEMP).Path
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($dbTemp)).DriveFormat -ne 'NTFS') { throw 'Require an NTFS temp directory for PostgreSQL' }
} elseif ($Suite -ne 'Scan') {
    if ($Library -eq 'Jellyfin') { throw 'Book tests require Komga' }
    $Library = 'Komga'
    $dbTemp = (Resolve-Path -LiteralPath $env:TEMP).Path
    if ([IO.DriveInfo]::new([IO.Path]::GetPathRoot($dbTemp)).DriveFormat -ne 'NTFS') { throw 'Require an NTFS temp directory for PostgreSQL' }
}
foreach ($file in @($check, $pwsh, $node, "$checkout/dist/packages/core/storage.js")) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw 'Missing tools, volume verifier or build' }
}
function Confirm-ReadinessScratchVolume {
    $answer = & $pwsh -NoProfile -NonInteractive -File $check 2>&1
    if ($LASTEXITCODE -ne 0 -or ($answer | Out-String) -notmatch '(?m)^OK\s*$') { throw 'Volume verification failed' }
    $dir = Get-Item -LiteralPath $processing -Force
    if ($dir.FullName -ne $processing -or !$dir.PSIsContainer -or
        ($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or (Get-PSDrive D).Free -le 20GB) {
        throw 'Unsafe or full Processing directory'
    }
}
function Confirm-ReadinessLibrary {
    param([Diagnostics.Process]$Server, [string]$Executable, [int]$Port)
    if ($Server.HasExited) { throw "Library process exited during startup with code $($Server.ExitCode)" }
    $listeners = @(Get-NetTCPConnection -State Listen -OwningProcess $Server.Id -ErrorAction SilentlyContinue)
    if ($listeners.Count -eq 0) { return 0 }
    if ($Server.HasExited -or (Get-Process -Id $Server.Id).Path -ne $Executable) { throw 'Server identity changed at listener' }
    $endpoint = $listeners[0]
    if ($listeners.Count -ne 1 -or $endpoint.LocalAddress -ne '127.0.0.1' -or
        $endpoint.LocalPort -lt 20000 -or $endpoint.LocalPort -in $excluded -or
        ($Port -and $endpoint.LocalPort -ne $Port)) { throw 'Unexpected listener' }
    $all = @(Get-NetTCPConnection -State Listen -LocalPort $endpoint.LocalPort)
    if ($all.Count -ne 1 -or $all[0].OwningProcess -ne $Server.Id) { throw 'Port ownership changed' }
    return $endpoint.LocalPort
}
function Invoke-ReadinessLibrary {
    param([string]$Kind)
    $komga = $Kind -eq 'Komga'
    $port = 0
    if ($komga) {
        $exe = Join-Path $tools 'java/bin/java.exe'
        $jar = Join-Path $tools 'komga.jar'
        if ((Get-FileHash -LiteralPath $jar).Hash -ne 'D24BD97EF38FA3CE12D1AFAC321433A496C462BCE28964F33346DF366B578C69') { throw 'Unexpected Komga bundle' }
    } else {
        $exe = Join-Path $tools 'jellyfin/jellyfin.exe'
        $selector = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
        try { $selector.Start(); $port = $selector.LocalEndpoint.Port } finally { $selector.Stop() }
        if ($port -lt 20000 -or $port -in $excluded) { throw 'Unsafe port' }
    }
    $exe = (Resolve-Path -LiteralPath $exe).Path
    $proof = (Resolve-Path -LiteralPath "$checkout/tests/readiness-$($Kind.ToLowerInvariant()).cjs").Path
    Confirm-ReadinessScratchVolume
    # FreePhysicalMemory is expressed in KiB.
    if ((Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 6MB) { throw 'Require 6 GiB of available RAM' }
    $name = 'readiness-' + $Kind.ToLowerInvariant() + '-' + [guid]::NewGuid().ToString('N')
    $root = (New-Item -ItemType Directory -Path (Join-Path $processing $name)).FullName
    $marker = [guid]::NewGuid().ToString('N')
    $markerPath = Join-Path $root '.test-owned'
    [IO.File]::WriteAllText($markerPath, $marker, [Text.UTF8Encoding]::new($false))
    $server = $null
    $child = $null
    $ready = $false
    try {
        # Mirror the empty enrolled layout inside the disposable root.
        foreach ($part in 'Processing','Downloads/Complete','Downloads/Incomplete','Artwork','Library') {
            $null = New-Item -ItemType Directory -Path (Join-Path $root $part)
        }
        if ($komga) {
            $line = '-Djava.awt.headless=true -Duser.home="' + $root + '" -Djava.io.tmpdir="' + $root + '" -XX:ActiveProcessorCount=2 -Xmx512m -jar "' + $jar + '" --server.address=127.0.0.1 --server.port=0 --komga.config-dir=. --komga.libraries-scan-cron=- --komga.check-new-version=false'
        } else {
            $config = (New-Item -ItemType Directory -Path "$root/config").FullName
            $network = "<NetworkConfiguration><InternalHttpPort>$port</InternalHttpPort><PublicHttpPort>$port</PublicHttpPort><EnableRemoteAccess>false</EnableRemoteAccess><EnableIPv6>false</EnableIPv6><EnableUPnP>false</EnableUPnP><AutoDiscovery>false</AutoDiscovery><LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></NetworkConfiguration>"
            [IO.File]::WriteAllText("$config/network.xml", $network, [Text.UTF8Encoding]::new($false))
            $line = '--datadir "' + $root + '" --configdir "' + $config + '" --cachedir "' + $root + '\cache" --logdir "' + $root + '\log" --webdir "' + $tools + '\jellyfin\jellyfin-web" --ffmpeg "' + $tools + '\jellyfin\ffmpeg.exe" --nonetchange'
        }
        $server = Start-Process -FilePath $exe -ArgumentList $line -WorkingDirectory $root -WindowStyle Hidden -UseNewEnvironment -PassThru -RedirectStandardOutput "$root/stdout.log" -RedirectStandardError "$root/stderr.log"
        $timer = [Diagnostics.Stopwatch]::StartNew()
        while ($timer.Elapsed.TotalSeconds -lt 125) {
            $actual = Confirm-ReadinessLibrary $server $exe $port
            if ($actual) {
                $port = $actual
                $http = @{ NoProxy = $true; MaximumRedirection = 0; TimeoutSec = 4 }
                try {
                    if ($komga) {
                        $ready = (Invoke-RestMethod @http "http://127.0.0.1:$port/api/v1/claim").isClaimed -eq $false
                    } else {
                        $health = Invoke-RestMethod @http "http://127.0.0.1:$port/health"
                        $identity = Invoke-RestMethod @http "http://127.0.0.1:$port/System/Info/Public"
                        $ready = $health -eq 'Healthy' -and $identity.StartupWizardCompleted -eq $false
                    }
                } catch { $ready = $false }
                if ($ready) { break }
            }
            Start-Sleep -Milliseconds 1200
        }
        if (!$ready) { throw 'No empty healthy private instance' }
        Confirm-ReadinessScratchVolume
        if ((Confirm-ReadinessLibrary $server $exe $port) -ne $port) { throw 'Lost listener' }
        "$Kind healthy loopback-only instance on $port with a new profile"
        $psi = [Diagnostics.ProcessStartInfo]::new($node)
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.WorkingDirectory = $checkout
        $psi.ArgumentList.Add($proof)
        $psi.Environment.Clear()
        $params = @{
            SystemRoot = $env:SystemRoot; WINDIR = $env:WINDIR; COMSPEC = $env:COMSPEC
            PATH = "$tools\pwsh;$tools\node-v24.24.0-win-x64;$env:SystemRoot\system32"
            TEMP = $root; TMP = $root; AUDIT_ROOT = $root; AUDIT_BOOT = $marker
            AUDIT_PORT = [string]$port; AUDIT_BUNDLE = $BundleRoot; AUDIT_SERVER = [string]$server.Id
        }
        foreach ($item in $params.GetEnumerator()) { $psi.Environment[$item.Key] = $item.Value }
        if ($Suite -ne 'Scan') {
            $psi.Environment['AUDIT_SUITE'] = $Suite
            $psi.Environment['AUDIT_PG_TEMP'] = $dbTemp
        }
        $child = [Diagnostics.Process]::Start($psi)
        if (!$child.WaitForExit(720000)) { throw 'Fixture timeout' }
        if ($child.ExitCode -ne 0) { throw "$Kind verification failed" }
        if ((Confirm-ReadinessLibrary $server $exe $port) -ne $port) { throw 'Server lost before verification' }
    } finally {
        if ($server -and !$server.HasExited) {
            if ((Get-Process -Id $server.Id).Path -ne $exe) { throw 'Unconfirmed server identity, retain sandbox' }
            Stop-Process -InputObject $server -Force
            if (!$server.WaitForExit(15000)) { throw 'Uncertain shutdown, retain sandbox' }
        }
        if (($child -and !$child.HasExited) -or
            ($server -and (Get-NetTCPConnection -State Listen -OwningProcess $server.Id -ErrorAction SilentlyContinue))) {
            throw 'Child process still active, retain sandbox'
        }
        Confirm-ReadinessScratchVolume
        $folder = Get-Item -LiteralPath $root -Force
        $absolute = (Resolve-Path -LiteralPath $root).Path
        if ($absolute -ne (Join-Path $processing $name) -or $folder.Name -ne $name -or
            $folder.Parent.FullName -ne $processing -or !$folder.PSIsContainer -or
            ($folder.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
            (Get-ChildItem -LiteralPath $root -Force -Recurse -Attributes ReparsePoint) -or
            [IO.File]::ReadAllText($markerPath) -cne $marker) { throw 'Unsafe cleanup, retain sandbox' }
        Remove-Item -LiteralPath $absolute -Recurse -Force
        if (Test-Path -LiteralPath $absolute) { throw 'Cleanup incomplete' }
        "$Kind child stopped and owned sandbox removed"
    }
}
if ($Library -ne 'Jellyfin') { Invoke-ReadinessLibrary Komga }
if ($Library -ne 'Komga') { Invoke-ReadinessLibrary Jellyfin }

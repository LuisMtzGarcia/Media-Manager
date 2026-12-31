function ConvertFrom-JellyfinPrivateLanAddress {
    param([AllowNull()][AllowEmptyString()][string]$Value)
    if([string]::IsNullOrWhiteSpace($Value)){return $null}
    $trimmed=$Value.Trim()
    if($trimmed.Length -ge 2 -and (($trimmed.StartsWith('"') -and $trimmed.EndsWith('"')) -or ($trimmed.StartsWith("'") -and $trimmed.EndsWith("'")))){
        $trimmed=$trimmed.Substring(1,$trimmed.Length-2).Trim()
    }
    if($trimmed -notmatch '^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$'){
        throw 'JELLYFIN_LAN_ADDRESS must be a private RFC1918 IPv4 address or empty'
    }
    $address=$null
    if(-not [System.Net.IPAddress]::TryParse($trimmed,[ref]$address) -or $address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork){
        throw 'JELLYFIN_LAN_ADDRESS must be a private RFC1918 IPv4 address or empty'
    }
    $bytes=$address.GetAddressBytes()
    $private=($bytes[0] -eq 10) -or ($bytes[0] -eq 172 -and $bytes[1] -ge 16 -and $bytes[1] -le 31) -or ($bytes[0] -eq 192 -and $bytes[1] -eq 168)
    if(-not $private){
        throw 'JELLYFIN_LAN_ADDRESS must be a private RFC1918 IPv4 address or empty'
    }
    return $address.IPAddressToString
}

function Get-JellyfinLanAddress {
    param(
        [Parameter(Mandatory=$true)][string]$RepositoryRoot,
        [AllowNull()][AllowEmptyString()][string]$EnvironmentValue=$null
    )
    $value=$EnvironmentValue
    if([string]::IsNullOrWhiteSpace($value)){
        $envPath=Join-Path $RepositoryRoot '.env'
        if(Test-Path -LiteralPath $envPath -PathType Leaf){
            $entry=@(Get-Content -LiteralPath $envPath | Where-Object { $_ -match '^\s*JELLYFIN_LAN_ADDRESS\s*=' })
            if($entry.Count -gt 0){
                $value=($entry[$entry.Count-1] -split '=',2)[1]
            }
        }
    }
    return (ConvertFrom-JellyfinPrivateLanAddress -Value $value)
}

function Get-JellyfinAllowedAddresses {
    param([AllowNull()][AllowEmptyString()][string]$LanAddress=$null)
    $list=@('127.0.0.1')
    if(-not [string]::IsNullOrWhiteSpace($LanAddress)){
        $list+=(ConvertFrom-JellyfinPrivateLanAddress -Value $LanAddress)
    }
    return $list
}

function Sync-JellyfinNetworkConfiguration {
    param(
        [Parameter(Mandatory=$true)][string]$Path,
        [Parameter(Mandatory=$true)][string[]]$AllowedAddresses
    )
    $normalized=@()
    foreach($address in $AllowedAddresses){
        if([string]::IsNullOrWhiteSpace([string]$address)){continue}
        $normalized+=[string]$address
    }
    if($normalized -notcontains '127.0.0.1'){
        throw 'Jellyfin loopback address must remain allowed'
    }
    if(@($normalized | Sort-Object -Unique).Count -ne $normalized.Count){
        throw 'Jellyfin allowed addresses contain duplicates'
    }
    $directory=Split-Path -Parent $Path
    if(-not [string]::IsNullOrWhiteSpace($directory)){
        New-Item -Type Directory -Force $directory | Out-Null
    }
    $encoding=New-Object System.Text.UTF8Encoding($false)
    if(-not (Test-Path -LiteralPath $Path -PathType Leaf)){
        $entries=($normalized | ForEach-Object { '<string>'+[System.Security.SecurityElement]::Escape($_)+'</string>' }) -join ''
        $template=@"
<?xml version="1.0" encoding="utf-8"?>
<NetworkConfiguration>
  <InternalHttpPort>18096</InternalHttpPort>
  <PublicHttpPort>18096</PublicHttpPort>
  <EnableRemoteAccess>false</EnableRemoteAccess>
  <EnableIPv6>false</EnableIPv6>
  <EnableUPnP>false</EnableUPnP>
  <AutoDiscovery>false</AutoDiscovery>
  <LocalNetworkAddresses>$entries</LocalNetworkAddresses>
</NetworkConfiguration>
"@
        [IO.File]::WriteAllText($Path,$template,$encoding)
        return $true
    }
    try{[xml]$document=Get-Content -Raw -LiteralPath $Path}catch{throw 'Invalid Jellyfin network configuration'}
    $root=$document.DocumentElement
    if($null -eq $root -or $root.Name -ne 'NetworkConfiguration'){
        throw 'Invalid Jellyfin network configuration'
    }
    $changed=$false
    foreach($name in 'EnableRemoteAccess','EnableIPv6','EnableUPnP','AutoDiscovery'){
        $node=$root.SelectSingleNode($name)
        if($null -eq $node){
            $node=$document.CreateElement($name)
            [void]$root.AppendChild($node)
        }
        if([string]$node.InnerText -ne 'false'){
            $node.InnerText='false'
            $changed=$true
        }
    }
    $node=$root.SelectSingleNode('LocalNetworkAddresses')
    if($null -eq $node){
        $node=$document.CreateElement('LocalNetworkAddresses')
        [void]$root.AppendChild($node)
        $changed=$true
    }
    $current=@($node.SelectNodes('string') | ForEach-Object { ([string]$_.InnerText).Trim() })
    $same=($current.Count -eq $normalized.Count)
    if($same){
        for($index=0;$index -lt $normalized.Count;$index++){
            if($current[$index] -ne $normalized[$index]){$same=$false;break}
        }
    }
    if(-not $same){
        $node.RemoveAll()
        foreach($address in $normalized){
            $child=$document.CreateElement('string')
            $child.InnerText=$address
            [void]$node.AppendChild($child)
        }
        $changed=$true
    }
    if($changed){
        [IO.File]::WriteAllText($Path,$document.OuterXml,$encoding)
    }
    return $changed
}

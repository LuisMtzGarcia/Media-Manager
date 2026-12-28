[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
function Get-PortableTool($name,$url,$hash,$folder){
    $file=".tools/$name"
    if(!(Test-Path $file)){curl.exe -fsSL --retry 2 $url -o $file}
    if((Get-FileHash $file).Hash -ne $hash){throw "Checksum mismatch for $name"}
    if(!$folder){return}
    $dest=".tools/$folder"
    if(Test-Path $dest){return}
    if($name -eq 'jelly.zip'){tar.exe -xf $file -C .tools}
    else{
        New-Item -ItemType Directory -Path $dest | Out-Null
        if($name -eq 'java.zip'){tar.exe -xf $file --strip-components 1 -C $dest}
        else{tar.exe -xf $file -C $dest}
    }
    if($LASTEXITCODE){throw "Cannot unpack $name"}
}
Get-PortableTool java.zip 'https://github.com/adoptium/temurin21-binaries/releases/download/jdk-21.0.13.1%2B2/OpenJDK21U-jre_x64_windows_hotspot_21.0.13.1_2.zip' e15ee1e54a5a3b38027a09cedfa87bc3348d7dd3ce50866dd3d9671d7fffc6c1 java
Get-PortableTool komga.jar 'https://github.com/gotson/komga/releases/download/1.30.3/komga-1.30.3.jar' d24bd97ef38fa3ce12d1afac321433a496c462bce28964f33346df366b578c69
Get-PortableTool jelly.zip 'https://repo.jellyfin.org/files/server/windows/latest-stable/amd64/jellyfin_12.4-amd64.zip' D62B5B30390213680FD1FAE5484082AE27B2A778CFD40A473AD7B1E4147D75A6 jellyfin
Get-PortableTool mi.zip 'https://mediaarea.net/download/binary/mediainfo/26.10/MediaInfo_CLI_26.10_Windows_x64.zip' 4CC94BD272903914C04F4F9A9F53A6C94B5EA6C6454CF738D29FA182C41E8A29 mi
Get-PortableTool mkv.7z 'https://mkvtoolnix.download/windows/releases/104.0/mkvtoolnix-64-bit-104.0.7z' 4D14B615819D2E106893D68114E45F7BBE8092DCB4C7C3599A0C0A52313321A9 mkv
Get-PortableTool dovi.zip 'https://github.com/quietvoid/dovi_tool/releases/download/2.3.4/dovi_tool-2.3.4-x86_64-pc-windows-msvc.zip' 0d9733d311dfe49f9dca0c350f7e6d978182673d333c6f07f7365daf9e6c81eb dovi
Get-PortableTool alass.zip 'https://github.com/kaegi/alass/releases/download/v2.0.0/alass-windows64.zip' E81A72F97F592910E909A2352D6B8C0DE0801C51AC1383BAD4EBF3F2ECDD2FD8 alass


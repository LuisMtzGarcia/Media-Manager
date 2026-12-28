[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
$tools=(Resolve-Path "$PSScriptRoot\..\.tools").Path
$name='blender-5.2.5-windows-x64'
$sha='1fad54a676c3bb08fdcb5a2ae1eaaf02f8c492af02bd5ca292bcdbb28b6bb29a'
$folder=Join-Path $tools $name
$archive=Join-Path $tools "$name.zip"
$exe=Join-Path $folder 'blender.exe'
if(!(Test-Path -LiteralPath $archive)){
    $download=Join-Path $tools "$name-$([guid]::NewGuid()).part"
    curl.exe --fail --silent --show-error --location --proto '=https' --max-time 600 --retry 2 --output $download "https://download.blender.org/release/Blender5.2/$name.zip"
    if($LASTEXITCODE -or (Get-FileHash -LiteralPath $download).Hash -ne $sha){throw "Blender download or verification failed"}
    [IO.File]::Move($download,$archive)
}
if((Get-FileHash -LiteralPath $archive).Hash -ne $sha){throw "Unexpected Blender archive"}
if(!(Test-Path -LiteralPath $folder)){
    $temp=Join-Path $tools "extract-$([guid]::NewGuid())"
    [IO.Compression.ZipFile]::ExtractToDirectory($archive,$temp)
    $source=Join-Path $temp $name
    if(!(Test-Path -LiteralPath (Join-Path $source 'blender.exe'))){throw "Unexpected Blender package"}
    [IO.Directory]::Move($source,$folder)
}
& $exe --version | Select-Object -First 4
if($LASTEXITCODE){throw "Blender version check failed"}

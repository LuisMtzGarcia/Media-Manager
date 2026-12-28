[CmdletBinding()]
param()
$ErrorActionPreference='Stop'
Set-Location "$PSScriptRoot\.."
. "$PSScriptRoot\env.ps1"
if(!(Test-Path .env) -or !(Test-Path dist/apps/manager/pair.js)){throw 'Start Media Manager with scripts/start.ps1 -Build first.'}
$paired=Test-Path -LiteralPath .runtime/telegram.env
$manual=Select-String -Path .env -Pattern '^\s*TELEGRAM_(USERS|TOKEN|PAIRED_AFTER)\s*=' -Quiet
if($env:TELEGRAM_TOKEN -or $env:TELEGRAM_USERS -or $env:TELEGRAM_PAIRED_AFTER -or ($manual -and $paired)){throw 'Conflicting Telegram configuration. Set TELEGRAM_TOKEN, TELEGRAM_USERS and TELEGRAM_PAIRED_AFTER in only one source.'}
if(!$paired -and !$manual){
    Write-Host 'Use a new, dedicated bot from @BotFather. Send /newbot there to create one.'
    Write-Host 'This pairs one private account and saves the token locally in .runtime/telegram.env.'
    $token=Read-Host 'Paste your bot token here and press Enter' -MaskInput
    try {
        $token | node.exe --env-file=.env dist/apps/manager/pair.js
        if($LASTEXITCODE){exit 1}
    } finally {
        $token=$null
    }
}
node.exe --env-file=.env --env-file-if-exists=.runtime/telegram.env dist/apps/manager/main.js telegram
if($LASTEXITCODE){throw 'Check the local services, token and any other Telegram launcher window.'}

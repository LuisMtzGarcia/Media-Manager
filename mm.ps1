$ErrorActionPreference='Stop'
Push-Location $PSScriptRoot
try{
    . "$PSScriptRoot\scripts\env.ps1"
    if(!(Test-Path dist/apps/manager/main.js)){throw 'Run scripts/start.ps1 first'}
    if(!$args){$args=@('chat')}
    if($MyInvocation.ExpectingInput){$input | node --env-file-if-exists=.env dist/apps/manager/main.js @args}
    else{node --env-file-if-exists=.env dist/apps/manager/main.js @args}
    if($LASTEXITCODE){throw 'Media Manager returned an error. See the code above.'}
}finally{Pop-Location}

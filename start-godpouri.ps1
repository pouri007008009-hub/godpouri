# این کد مال گادپوریه — اتصال ویندوز با نشانی و کلیدهای همان حساب.
$ErrorActionPreference = 'Stop'
$null = Get-Command node -ErrorAction Stop

function Read-BridgeSecret([string] $Prompt) {
    $secret = Read-Host -Prompt $Prompt -AsSecureString
    $buffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer)
    } finally {
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer)
        $secret.Dispose()
    }
}

$godpouriOrigin = (Read-Host 'Private ChatGPT Site URL').Trim()
$godpouriBridgeKey = Read-BridgeSecret 'Windows BRIDGE_KEY'
$godpouriSiteToken = Read-BridgeSecret 'Site service token'
$godpouriDesktopChoice = (Read-Host 'Include my Windows Desktop? (y/N)') -match '^[yY]$'
$godpouriBridgeConfig = [ordered]@{
    siteOrigin = $godpouriOrigin
    bridgeKey = $godpouriBridgeKey
    siteToken = $godpouriSiteToken
    includeDesktop = $godpouriDesktopChoice
}
$godpouriPriorMode = $env:CHAT_APPROVAL_DEMO_RUN
try {
    $env:CHAT_APPROVAL_DEMO_RUN = '1'
    ConvertTo-Json -InputObject $godpouriBridgeConfig -Compress | node (Join-Path $PSScriptRoot 'bridge.mjs')
    if ($LASTEXITCODE -ne 0) { throw 'The godpouri bridge stopped before completing setup.' }
} finally {
    $env:CHAT_APPROVAL_DEMO_RUN = $godpouriPriorMode
    Remove-Variable godpouriBridgeConfig, godpouriBridgeKey, godpouriSiteToken -ErrorAction SilentlyContinue
}

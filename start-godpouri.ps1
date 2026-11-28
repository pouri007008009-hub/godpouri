param([switch]$Console)
$ErrorActionPreference = 'Stop'
$null = Get-Command node -ErrorAction Stop

function Read-BridgeSecret([string] $Prompt) {
    $secret = Read-Host -Prompt $Prompt -AsSecureString
    $buffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secret)
    try {
        [Runtime.InteropServices.Marshal]::PtrToStringBSTR($buffer)
    } finally {
        # این بافر دست خودمونه. حتی اگه خوندن ورودی خطا داد باید همین‌جا پاکش کنیم.
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($buffer)
        $secret.Dispose()
    }
}

if ($Console) {
    $godpouriBridgeConfig = [ordered]@{
        siteOrigin = (Read-Host 'Private ChatGPT Site URL').Trim()
        bridgeKey = Read-BridgeSecret 'Windows BRIDGE_KEY'
        siteToken = Read-BridgeSecret 'Site service token'
        includeDesktop = (Read-Host 'Include my Windows Desktop? (y/N)') -match '^[yY]$'
        allowDeviceActions = (Read-Host 'Allow file and app requests that I review on this PC? (y/N)') -match '^[yY]$'
    }
} else {
    $godpouriBridgeConfig = & (Join-Path $PSScriptRoot 'windows-connect.ps1')
    if (!$godpouriBridgeConfig) { return }
}
$godpouriPriorMode = $env:CHAT_APPROVAL_DEMO_RUN
try {
    $env:CHAT_APPROVAL_DEMO_RUN = '1'
    $bridgeScript = Join-Path $PSScriptRoot 'bridge.mjs'
    # کلیدها رو از ورودی استاندارد بده که توی خط فرمان پردازه دیده نشن.
    $OutputEncoding = [Text.UTF8Encoding]::new($false)
    ConvertTo-Json -InputObject $godpouriBridgeConfig -Depth 6 -Compress | node $bridgeScript
    if ($LASTEXITCODE -ne 0) {
        throw 'The godpouri bridge stopped before completing setup.'
    }
} finally {
    $env:CHAT_APPROVAL_DEMO_RUN = $godpouriPriorMode
    Remove-Variable godpouriBridgeConfig, godpouriBridgeKey, godpouriSiteToken -ErrorAction SilentlyContinue
}

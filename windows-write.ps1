$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsFileIdentity.cs')
$change = [Console]::In.ReadToEnd() | ConvertFrom-Json
$next = [Convert]::FromBase64String($change.data)
if ($next.Length -gt 24576) { throw 'File too large' }
$guard = [GodpouriFileIdentity]::HoldDirectories([IO.Path]::GetDirectoryName($change.path))
$file = $null
$sha = [Security.Cryptography.SHA256]::Create()
try {
    $file = [IO.File]::Open($change.path, 'Open', 'ReadWrite', 'None')
    # قفل روی خود فایله. مجوز NTFS و داده‌های همراهش هم با نوشتن روی همین هندل حفظ می‌شن.
    [GodpouriFileIdentity]::Check($file.SafeFileHandle, $change.path, $change.device, $change.inode)
    if ($file.Length -gt 24576) { throw 'File changed' }
    $reader = [IO.BinaryReader]::new($file, [Text.Encoding]::UTF8, $true)
    try { $original = $reader.ReadBytes([int]$file.Length) } finally { $reader.Dispose() }
    function Get-Digest([byte[]] $bytes) { [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-','').ToLowerInvariant() }
    if ((Get-Digest $original) -cne $change.before -or (Get-Digest $next) -cne $change.after) { throw 'Content changed' }
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $change.until) { throw 'Approval expired' }
    try {
        $file.Position = 0
        $file.Write($next, 0, $next.Length)
        $file.SetLength($next.Length)
        $file.Flush($true)
        $file.Position = 0
        $actual = [BitConverter]::ToString($sha.ComputeHash($file)).Replace('-','').ToLowerInvariant()
        if ($actual -cne $change.after) { throw 'Readback failed' }
    } catch {
        $file.Position = 0
        $file.Write($original, 0, $original.Length)
        $file.SetLength($original.Length)
        $file.Flush($true)
        throw
    }
    [Console]::Write((@{hash=$actual} | ConvertTo-Json -Compress))
} finally {
    if ($file) { $file.Dispose() }
    $guard.Dispose()
    $sha.Dispose()
}

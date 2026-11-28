$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$job = [Console]::In.ReadToEnd() | ConvertFrom-Json
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsFileIdentity.cs')
Add-Type -Path (Join-Path $PSScriptRoot 'GrantedFileIO.cs')
$guard = $handle = $stream = $null
$staging = $false
try {
    $target = [IO.Path]::GetFullPath([string]$job.target)
    $parent = [IO.Path]::GetDirectoryName($target)
    if (!$target.StartsWith(([string]$job.root).TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'permission' }
    if (![IO.Directory]::Exists($parent)) { throw 'missing' }
    $guard = [GodpouriFileIdentity]::HoldDirectories($parent)
    [GodpouriFileIdentity]::CheckDirectory($job.root, $job.volume, $job.inode)
    $create = $job.operation -ceq 'create'
    if ($create) {
        if ([IO.File]::Exists($target) -or [IO.Directory]::Exists($target)) { throw 'exists' }
        $opened = [IO.Path]::Combine($parent, '.godpouri-' + [Guid]::NewGuid().ToString('N'))
        $handle = [GodpouriFileIdentity]::CreateForMove($opened)
        $staging = $true
    } else {
        if (![IO.File]::Exists($target)) { throw 'missing' }
        $opened = $target
        $writing = $job.operation -notin @('read', 'count_matches')
        $handle = [GodpouriFileIdentity]::Hold($opened, $false, $writing, $false)
    }
    $id = [GodpouriFileIdentity]::Identity($handle, $opened, $false)
    if ($job.operation -eq 'read') {
        $stream = [IO.FileStream]::new($handle, [IO.FileAccess]::Read)
        $result = [GodpouriPathFiles]::Read($stream, $id, $job.offset, $job.length, $job.revision, $job.until)
        $body = @{name=[IO.Path]::GetFileName($target); size=$result.Size; data=$result.Data; revision=$result.Revision}
    } elseif ($job.operation -eq 'count_matches') {
        $stream = [IO.FileStream]::new($handle, [IO.FileAccess]::Read)
        $needle = [Convert]::FromBase64String($job.before)
        $result = [GodpouriPathFiles]::Count($stream, $id, $needle, $job.revision, $job.until)
        $body = @{matches=$result.Matches; size=$result.Size; revision=$result.Revision}
    } else {
        [byte[]]$before = @()
        [byte[]]$after = @()
        $bulk = $job.operation -eq 'replace_all'
        if ($job.operation -eq 'edit' -or $bulk) {
            $before = [Convert]::FromBase64String($job.before)
            $after = [Convert]::FromBase64String($job.after)
        }
        $stream = [IO.FileStream]::new($handle, [IO.FileAccess]::ReadWrite)
        $result = [GodpouriPathFiles]::Write(
            $stream, $id, $job.staged, $job.revision, $before, $after,
            $create, $bulk, [long]$job.expectedMatches, $job.cache, $job.until)
        if ($create) {
            if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $job.until) { throw 'io' }
            # مقصد فقط وقتی اسم خودش رو می‌گیره که همهٔ بایت‌ها نوشته و بازخوانی شده باشن.
            [GodpouriFileIdentity]::MoveSelected($handle, $target)
            $staging = $false
        }
        $body = @{committed=$true; size=$result.Size; revision=$result.Revision}
        if ($bulk) { $body.replacements = $result.Matches }
    }
    $reply = @{status='done'; result=$body}
} catch {
    $reason = $_.Exception.GetBaseException().Message
    $code = if ($reason -in @('missing','exists','changed','match','count','permission')) { $reason } else { 'io' }
    $status = if ($reason -eq 'unknown') { 'unknown' } else { 'failed' }
    $reply = @{status=$status; code=$code}
} finally {
    if ($staging -and $handle) { try { [GodpouriFileIdentity]::DeleteSelected($handle) } catch {} }
    if ($stream) { $stream.Dispose() }
    if ($handle) { $handle.Dispose() }
    if ($guard) { $guard.Dispose() }
}
[Console]::Write(($reply | ConvertTo-Json -Depth 5 -Compress))

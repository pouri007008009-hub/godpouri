$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsFileIdentity.cs')
$request = [Console]::In.ReadToEnd() | ConvertFrom-Json
$scope = [GodpouriFileIdentity]::HoldDirectories($request.folder)
try {
    [GodpouriFileIdentity]::CheckDirectory($request.folder, $request.device, $request.inode)
    $search = $null -ne $request.query
    $blocked = [regex]::new($request.patterns.blocked, 'IgnoreCase,CultureInvariant')
    $device = [regex]::new($request.patterns.device, 'IgnoreCase,CultureInvariant')
    $found = [Collections.Generic.List[object]]::new()
    $queue = [Collections.Generic.Queue[object]]::new()
    $queue.Enqueue(@{name=$request.subpath;depth=0})
    $inspected = 0
    $directories = 1
    $truncated = $false
    $finished = $false
    while ($queue.Count -and !$finished) {
        $next = $queue.Dequeue()
        $path = [IO.Path]::Combine($request.folder, $next.name)
        $guard = $null
        try {
            # تا آخر شمردن اسم‌ها، مسیر پوشه رو روی همون مقصد نگه دار.
            $guard = [GodpouriFileIdentity]::HoldDirectories($path)
            foreach ($item in [IO.DirectoryInfo]::new($path).EnumerateFileSystemInfos()) {
                $inspected++
                if (($search -and ($inspected -gt 1600 -or $found.Count -ge 50)) -or
                    (!$search -and ($inspected -gt 400 -or $found.Count -ge 80))) {
                    $truncated = $true
                    $finished = $true
                    break
                }
                $name = $item.Name
                $relative = if ($next.name) { $next.name + '/' + $name } else { $name }
                if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or
                    $blocked.IsMatch($name) -or $device.IsMatch($name) -or $name -match '[<>:"|?*\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[. ]$' -or
                    $relative.Length -gt 220) { continue }
                $kind = if ($item -is [IO.DirectoryInfo]) { 'folder' } else { 'file' }
                if (!$search) { $found.Add(@{name=$name;kind=$kind}); continue }
                if ($name.IndexOf($request.query, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
                    $found.Add(@{path=$relative;kind=$kind})
                }
                if ($kind -eq 'folder') {
                    if ($next.depth -ge 5 -or $directories -ge 160) { $truncated=$true; continue }
                    $directories++
                    $queue.Enqueue(@{name=$relative;depth=($next.depth+1)})
                }
            }
        } catch {
            if ($next.name -eq $request.subpath) { throw }
            $truncated = $true
        } finally { if ($guard) { $guard.Dispose() } }
    }
    $result = @{folder=$request.subpath;truncated=$truncated}
    if ($search) { $result.matches=$found.ToArray() } else { $result.entries=$found.ToArray() }
    [Console]::Write(($result | ConvertTo-Json -Depth 4 -Compress))
} finally { $scope.Dispose() }

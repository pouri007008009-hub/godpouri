$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsFileIdentity.cs')
[Windows.Forms.Application]::EnableVisualStyles()

function Assert-ActionTime {
    if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $job.until) {
        throw [OperationCanceledException]::new()
    }
}

function Confirm-Action([string] $message) {
    Assert-ActionTime
    $form = [Windows.Forms.Form]::new()
    try {
        $form.Text = 'گادپوری | بررسی درخواست'
        $form.StartPosition = 'CenterScreen'
        $form.ClientSize = [Drawing.Size]::new(650, 360)
        $form.MinimumSize = [Drawing.Size]::new(360, 240)
        $preview = [Windows.Forms.TextBox]::new()
        $preview.Multiline = $true
        $preview.ReadOnly = $true
        $preview.RightToLeft = 'Yes'
        $preview.ScrollBars = 'Vertical'
        $preview.Dock = 'Fill'
        $preview.Text = Format-ReviewText $message
        $preview.Select(0, 0)
        $buttons = [Windows.Forms.FlowLayoutPanel]::new()
        $buttons.Dock = 'Bottom'
        $buttons.Height = 44
        $buttons.FlowDirection = 'RightToLeft'
        $approve = [Windows.Forms.Button]::new()
        $approve.Text = 'تأیید'
        $approve.DialogResult = 'OK'
        $cancel = [Windows.Forms.Button]::new()
        $cancel.Text = 'لغو'
        $cancel.DialogResult = 'Cancel'
        $buttons.Controls.Add($cancel)
        $buttons.Controls.Add($approve)
        $form.Controls.Add($preview)
        $form.Controls.Add($buttons)
        $form.AcceptButton = $cancel
        $form.CancelButton = $cancel
        $form.ActiveControl = $cancel
        if ($form.ShowDialog() -ne 'OK') { throw [OperationCanceledException]::new() }
    } finally { $form.Dispose() }
    Assert-ActionTime
}

function Format-ReviewText([string] $value) {
    # نیم‌فاصلهٔ فارسی رو نگه دار. علامتی که می‌تونه جهت جمله رو عوض کنه باید توی پنجره دیده بشه.
    $hidden = '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]'
    return [regex]::Replace($value, $hidden, { param($match) '[U+{0:X4}]' -f [int][char]$match.Value })
}

function Assert-LocalPath([string] $path) {
    if ($path -notmatch '^[A-Za-z]:[\\/]' -or $path -match '[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]') {
        throw 'Choose a local path with a visible name'
    }
    $item = Get-Item -LiteralPath $path -Force
    while ($null -ne $item) {
        if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Linked paths are not supported' }
        if ($item -is [IO.FileInfo]) { $item = $item.Directory } else { $item = $item.Parent }
    }
}

function Pick-File {
    $picker = [Windows.Forms.OpenFileDialog]::new()
    try {
        $picker.Title = 'فایل مورد نظر را خودت انتخاب کن'
        $picker.CheckFileExists = $true
        $picker.Multiselect = $false
        $picker.DereferenceLinks = $false
        if ($picker.ShowDialog() -ne 'OK') { throw [OperationCanceledException]::new() }
        Assert-LocalPath $picker.FileName
        return $picker.FileName
    } finally {
        $picker.Dispose()
    }
}

function Pick-Folder {
    $picker = [Windows.Forms.FolderBrowserDialog]::new()
    try {
        $picker.Description = 'پوشهٔ مقصد این درخواست را انتخاب کن'
        $picker.ShowNewFolderButton = $false
        if ($picker.ShowDialog() -ne 'OK') { throw [OperationCanceledException]::new() }
        Assert-LocalPath $picker.SelectedPath
        return $picker.SelectedPath
    } finally {
        $picker.Dispose()
    }
}

function Invoke-ApplicationChoice {
    $apps = @(Get-StartApps | Where-Object {
        $_.Name -and $_.AppID -and $_.Name.Length -le 180 -and $_.Name -notmatch '[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]'
    } | Sort-Object Name)
    if ($job.operation -eq 'list') {
        Confirm-Action 'نام برنامه‌های منوی Start برای همین درخواست به چت فرستاده شود؟'
        return @{ apps = @($apps | Select-Object -First 250 -ExpandProperty Name); truncated = $apps.Count -gt 250 }
    }
    if ($job.operation -ne 'open') { throw 'Unknown app action' }
    $form = [Windows.Forms.Form]::new()
    try {
        $form.Text = 'گادپوری | انتخاب برنامه'
        $form.Width = 490
        $form.Height = 520
        $form.StartPosition = 'CenterScreen'
        $form.RightToLeft = 'Yes'
        $list = [Windows.Forms.ListBox]::new()
        $list.Dock = 'Fill'
        [void]$form.Controls.Add($list)
        foreach ($app in $apps) { [void]$list.Items.Add($app.Name) }
        $list.SelectedIndex = $list.FindStringExact([string]$job.application)
        $button = [Windows.Forms.Button]::new()
        $button.Text = 'باز کردن برنامهٔ انتخابی'
        $button.Dock = 'Bottom'
        $button.DialogResult = 'OK'
        [void]$form.Controls.Add($button)
        if ($form.ShowDialog() -ne 'OK' -or $list.SelectedIndex -lt 0) { throw [OperationCanceledException]::new() }
        $selected = $apps[$list.SelectedIndex]
        Assert-ActionTime
        # شناسه رو از خود منوی Start گرفتیم. چت فقط می‌تونه اسم برنامه رو پیشنهاد بده.
        $shell = New-Object -ComObject Shell.Application
        $folder = $shell.NameSpace('shell:AppsFolder')
        $entry = $folder.ParseName($selected.AppID)
        if ($null -eq $entry) { throw 'App entry unavailable' }
        $script:changeAttempted = $true
        $entry.InvokeVerb()
        return @{ name = $selected.Name }
    } finally {
        $form.Dispose()
    }
}

function Invoke-FileChoice {
    $source = $null
    $operation = [string]$job.operation
    $titles = @{ list='فهرست پوشه'; read='خواندن فایل'; create='ساخت فایل'; replace='جایگزینی کل محتوای فایل'; copy='کپی فایل'; move='انتقال فایل'; delete='حذف دائمی فایل'; mkdir='ساخت پوشه' }
    if (!$titles.ContainsKey($operation)) { throw 'Unknown file action' }
    $title = $titles[$operation]
    $hintText = if ($job.hint) { [Environment]::NewLine + 'درخواست چت | ' + $job.hint } else { '' }
    Confirm-Action ($title + $hintText + [Environment]::NewLine + 'انتخاب روی همین دستگاه انجام شود؟')
    if ($operation -eq 'list') {
        $selected = Pick-Folder
        $guard = [GodpouriFileIdentity]::HoldDirectories($selected)
        try {
            Confirm-Action ('نام فایل‌ها و پوشه‌های این مسیر به چت فرستاده شود؟' + [Environment]::NewLine + $selected)
            $entries = [Collections.Generic.List[object]]::new()
            $truncated = $false
            foreach ($item in [IO.DirectoryInfo]::new($selected).EnumerateFileSystemInfos()) {
                Assert-ActionTime
                if ($entries.Count -eq 120) { $truncated = $true; break }
                if ($item.Name.Length -gt 180 -or $item.Name -match '[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]') { continue }
                $kind = if ($item -is [IO.DirectoryInfo]) { 'folder' } else { 'file' }
                $entries.Add(@{name=$item.Name;kind=$kind})
            }
            return @{entries=$entries.ToArray();truncated=$truncated}
        } finally { $guard.Dispose() }
    }
    if ($operation -in 'create','mkdir') {
        $folder = Pick-Folder
        $name = [string]$job.filename
        if (!$name -or $name.Length -gt 180 -or $name -match '[<>:"/\\|?*\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]|[. ]$' -or
            $name -match '^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(\.|$)') { throw 'Invalid name' }
        $target = [IO.Path]::Combine($folder, $name)
        if (Test-Path -LiteralPath $target) { throw 'Destination exists' }
    } else {
        $source = Pick-File
        $name = [IO.Path]::GetFileName($source)
        $target = $source
        if ($operation -in 'copy','move') { $target = [IO.Path]::Combine((Pick-Folder), $name) }
    }
    $summary = $title + [Environment]::NewLine + $target
    if ($operation -in 'copy','move') { $summary = $title + [Environment]::NewLine + $source + [Environment]::NewLine + $target }
    if ($operation -in 'create','replace') {
        $bytes = [Convert]::FromBase64String($job.data)
        if ($bytes.Length -gt 65536) { throw 'Use the path tool to send multiple parts' }
        $digest = [Security.Cryptography.SHA256]::Create()
        try { $hex = [BitConverter]::ToString($digest.ComputeHash($bytes)).Replace('-','') } finally { $digest.Dispose() }
        $summary += [Environment]::NewLine + $bytes.Length + ' بایت | SHA-256 ' + $hex
        if ($job.encoding -eq 'utf8') {
            $preview = [Text.Encoding]::UTF8.GetString($bytes)
            $summary += [Environment]::NewLine + $preview
        } else {
            $summary += [Environment]::NewLine + 'Base64' + [Environment]::NewLine + $job.data
        }
    }
    if ($operation -eq 'read') { $summary += [Environment]::NewLine + 'بایت ابتدایی ' + $job.offset + ' | حداکثر ' + $job.length + ' بایت به چت فرستاده می‌شود.' }
    if ($source) { Assert-LocalPath $source }
    $parent = [IO.Path]::GetDirectoryName($target)
    Assert-LocalPath $parent
    $folderHandle = [GodpouriFileIdentity]::HoldDirectories($parent)
    $handle = $null
    $inputFile = $null
    try {
        if ($source) {
            $willRemove = $operation -in 'move','delete'
            $handle = [GodpouriFileIdentity]::Hold($source, $false, ($operation -eq 'replace'), $willRemove)
            if ($operation -notin 'move','delete') {
                $access = if ($operation -eq 'replace') { [IO.FileAccess]::ReadWrite } else { [IO.FileAccess]::Read }
                $inputFile = [IO.FileStream]::new($handle, $access)
            }
        }
        Confirm-Action $summary
        switch ($operation) {
            'read' {
                if ($job.length -lt 1 -or $job.length -gt 65536 -or $job.offset -lt 0) { throw 'Invalid range' }
                $stream = $inputFile
                if ($job.offset -gt $stream.Length) { throw 'Range outside file' }
                $stream.Position = $job.offset
                $buffer = [byte[]]::new([int][Math]::Min($job.length, $stream.Length - $stream.Position))
                $used = 0
                while ($used -lt $buffer.Length) {
                    $count = $stream.Read($buffer, $used, $buffer.Length - $used)
                    if (!$count) { throw 'File changed during read' }
                    $used += $count
                }
                return @{ name=$name; data=[Convert]::ToBase64String($buffer); size=$stream.Length }
            }
            { $_ -in 'copy','create' } {
                $scratch = [IO.Path]::Combine($parent, '.godpouri-' + [Guid]::NewGuid())
                $created = $false
                try {
                    if ($operation -eq 'copy') {
                        [IO.File]::Copy($source, $scratch, $false)
                        $created = $true
                    } else {
                        $stream = [IO.File]::Open($scratch, 'CreateNew', 'Write', 'None')
                        $created = $true
                        try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
                    }
                    Assert-ActionTime
                    $script:changeAttempted = $true
                    [IO.File]::Move($scratch, $target)
                    $created = $false
                } finally { if ($created) { [IO.File]::Delete($scratch) } }
            }
            'replace' {
                if ($inputFile.Length -gt 1048576) { throw 'File too large for rollback' }
                $reader = [IO.BinaryReader]::new($inputFile, [Text.Encoding]::UTF8, $true)
                try { $old = $reader.ReadBytes([int]$inputFile.Length) } finally { $reader.Dispose() }
                $script:changeAttempted = $true
                try {
                    $inputFile.Position = 0
                    $inputFile.Write($bytes, 0, $bytes.Length)
                    $inputFile.SetLength($bytes.Length)
                    $inputFile.Flush($true)
                    $inputFile.Position = 0
                    $digest = [Security.Cryptography.SHA256]::Create()
                    try { $actual = [BitConverter]::ToString($digest.ComputeHash($inputFile)).Replace('-','') } finally { $digest.Dispose() }
                    if ($actual -cne $hex) { throw 'Readback failed' }
                } catch {
                    $inputFile.Position = 0
                    $inputFile.Write($old, 0, $old.Length)
                    $inputFile.SetLength($old.Length)
                    $inputFile.Flush($true)
                    throw
                }
            }
            'move' { $script:changeAttempted = $true; [GodpouriFileIdentity]::MoveSelected($handle, $target) }
            'delete' { $script:changeAttempted = $true; [GodpouriFileIdentity]::DeleteSelected($handle) }
            'mkdir' { $script:changeAttempted = $true; [void](New-Item -ItemType Directory -Path $target -ErrorAction Stop) }
        }
        return @{ name=$name }
    } finally {
        if ($inputFile) { $inputFile.Dispose() }
        if ($handle) { $handle.Dispose() }
        $folderHandle.Dispose()
    }
}

$job = [Console]::In.ReadToEnd() | ConvertFrom-Json
$script:changeAttempted = $false
try {
    Assert-ActionTime
    if ($job.category -eq 'app') { $value = Invoke-ApplicationChoice }
    elseif ($job.category -eq 'file') { $value = Invoke-FileChoice }
    elseif ($job.category -eq 'approval') {
        Confirm-Action ('تأیید نهایی تغییر روی ویندوز' + [Environment]::NewLine + $job.root + '/' + $job.path +
            [Environment]::NewLine + 'قبل | ' + $job.before + [Environment]::NewLine + 'بعد | ' + $job.after)
        $value = @{}
    }
    else { throw 'Invalid action' }
    $result = @{status='done'; result=$value}
} catch [OperationCanceledException] {
    $result = @{status='cancelled'}
} catch {
    # خطای ویندوز معمولاً مسیر کامل فایل رو داره. نتیجهٔ چت به اسم و وضعیت بسنده می‌کنه.
    $outcome = if ($script:changeAttempted) { 'unknown' } else { 'failed' }
    $result = @{status=$outcome}
}
[Console]::Write(($result | ConvertTo-Json -Depth 5 -Compress))

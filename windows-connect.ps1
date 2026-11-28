$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
Add-Type -Path (Join-Path $PSScriptRoot 'WindowsFileIdentity.cs')
[Windows.Forms.Application]::EnableVisualStyles()
$vault = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Software\Godpouri\Windows44')
$window = [Windows.Forms.Form]::new()
$state = @{ config=$null; bound=''; loaded=$null; paired=$null }
function Open-Settings([string]$sealed) {
    if (!$sealed) { return $null }
    $value = ConvertTo-SecureString $sealed
    $raw = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($value)
    try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($raw) | ConvertFrom-Json) }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($raw); $value.Dispose() }
}
function Origin-Of([string]$text) {
    if ($text.Trim() -notmatch '^https://[a-z0-9][a-z0-9.-]*\.chatgpt\.site/?$') { throw 'نشانی HTTPS سایت خصوصی را وارد کن.' }
    return $text.Trim().TrimEnd('/').ToLowerInvariant()
}
function Add-Label([string]$text, [int]$y) {
    $label = [Windows.Forms.Label]::new()
    $label.Text = $text
    $label.SetBounds(18,$y,668,24)
    $window.Controls.Add($label)
}
function Add-Field([int]$y, [bool]$secret) {
    $field = [Windows.Forms.TextBox]::new()
    $field.SetBounds(18,$y,664,27)
    $field.RightToLeft = 'No'
    $field.UseSystemPasswordChar = $secret
    $window.Controls.Add($field)
    return $field
}
function Add-Button([string]$caption, [int]$x, [int]$y, [int]$width) {
    $b = [Windows.Forms.Button]::new()
    $b.Text = $caption
    $b.SetBounds($x, $y, $width, 32)
    $window.Controls.Add($b)
    return $b
}
function Add-Check([string]$caption, [int]$y) {
    $box = [Windows.Forms.CheckBox]::new()
    $box.Text = $caption
    $box.SetBounds(18,$y,664,27)
    $window.Controls.Add($box)
    return $box
}
function Set-Row($grant) {
    foreach ($item in @($list.Items)) {
        if ($item.Tag.path -ieq $grant.path) { $list.Items.Remove($item); break }
    }
    $row = [Windows.Forms.ListViewItem]::new([string]$grant.path)
    $role = if ($grant.writable) { 'خواندن و ویرایش' } else { 'فقط خواندن' }
    [void]$row.SubItems.Add($role)
    $row.Tag = $grant
    [void]$list.Items.Add($row)
}
function Copy-SelectedFolder {
    if ($list.SelectedItems.Count -ne 1) { return }
    try {
        [Windows.Forms.Clipboard]::SetText([string]$list.SelectedItems[0].Tag.path)
        $notice.Text = 'مسیر کپی شد. در چت، نام فایل را به انتهای آن اضافه کن.'
    } catch { $notice.Text = 'کپی نشد. دوباره امتحان کن.' }
}
function Add-Grant([bool]$allowWrite) {
    try {
        $binding = Origin-Of $origin.Text
        $picker = [Windows.Forms.FolderBrowserDialog]::new()
        try {
            $picker.Description = 'چت به فایل‌های همین پوشه و زیرپوشه‌های آن دسترسی خواهد داشت.'
            if ($picker.ShowDialog($window) -ne 'OK') { return }
            $folder = [IO.Path]::GetFullPath($picker.SelectedPath)
        } finally { $picker.Dispose() }
        $prefix = $folder.TrimEnd('\') + '\'
        $userPath = [Environment]::GetFolderPath('UserProfile').TrimEnd('\') + '\'
        if ($folder -notmatch '^[A-Za-z]:\\' -or $userPath.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or
            $folder -match '(?i)\\(?:\.|AppData(?:\\|$)|Windows(?:\\|$)|ProgramData(?:\\|$)|Program Files(?: \(x86\))?(?:\\|$)|Startup(?:\\|$))') { throw 'یک پوشهٔ شخصی یا کاری را انتخاب کن.' }
        if ($list.Items.Count -ge 64 -and !(@($list.Items) | Where-Object { $_.Tag.path -ieq $folder })) { throw 'فهرست پوشه‌ها پر است.' }
        $guard = [GodpouriFileIdentity]::HoldDirectories($folder)
        try {
            $h = [GodpouriFileIdentity]::Hold($folder,$true,$false,$false)
            try { $identity = [GodpouriFileIdentity]::Identity($h,$folder,$true) } finally { $h.Dispose() }
        } finally { $guard.Dispose() }
        $state.bound = $binding
        Set-Row ([pscustomobject]@{ path=$folder; writable=$allowWrite; identity=$identity })
        $notice.Text = 'مجوز با زدن «ذخیره و اتصال» ثبت می‌شود.'
    } catch { $notice.Text = 'پوشه ثبت نشد. نشانی سایت و یک پوشهٔ واقعیِ شخصی را بررسی کن.' }
}
try {
    $window.Text = 'گادپوری | اتصال ویندوز به چت'
    $window.ClientSize = [Drawing.Size]::new(700,650)
    $window.FormBorderStyle = 'FixedDialog'
    $window.MaximizeBox = $false
    $window.StartPosition = 'CenterScreen'
    $window.RightToLeft = 'Yes'
    $window.Font = [Drawing.Font]::new('Tahoma',9)
    Add-Label 'نشانی سایت خصوصی' 13
    $origin = Add-Field 38 $false
    Add-Label 'کلید اتصال ویندوز' 73
    $bridge = Add-Field 98 $true
    Add-Label 'توکن دسترسی سایت' 132
    $token = Add-Field 157 $true
    $remember = Add-Check 'کلیدها را رمز‌شده برای اتصال بعدی در همین حساب ویندوز نگه دار' 192
    Add-Label 'پوشه‌هایی که چت با وارد کردن مسیر می‌تواند باز کند' 230
    $list = [Windows.Forms.ListView]::new()
    $list.SetBounds(18,261,664,145)
    $list.View = 'Details'
    $list.FullRowSelect = $true
    $list.MultiSelect = $false
    $list.Add_DoubleClick({ Copy-SelectedFolder })
    $list.Add_KeyDown({
        param($sender, $eventArgs)
        if ($eventArgs.Control -and $eventArgs.KeyCode -eq 'C') {
            Copy-SelectedFolder
            $eventArgs.SuppressKeyPress = $true
        }
    })
    $list.RightToLeft='No'
    [void]$list.Columns.Add('مسیر پوشه',480)
    [void]$list.Columns.Add('مجوز',160)
    $window.Controls.Add($list)
    $read = Add-Button 'افزودن پوشهٔ خواندنی' 477 414 205
    $edit = Add-Button 'افزودن پوشهٔ قابل ویرایش' 241 414 224
    $remove = Add-Button 'برداشتن مجوز انتخاب‌شده' 18 414 212
    $read.Add_Click({ Add-Grant $false }); $edit.Add_Click({ Add-Grant $true })
    $remove.Add_Click({ if ($list.SelectedItems.Count) { $list.Items.Remove($list.SelectedItems[0]); $notice.Text = 'برای ثبت برداشتن مجوز، ذخیره را بزن.' } })
    $attended = Add-Check 'انتخاب دستی فایل و باز کردن برنامه‌ها هم فعال باشد' 458
    $desktop = Add-Check 'ابزارهای قدیمی Desktop هم فعال باشند' 490
    Add-Label 'برای کپی مسیر، روی پوشه دوبار بزن. برای قطع دسترسی پنجرهٔ پل را ببند.' 530
    $notice = [Windows.Forms.Label]::new()
    $notice.SetBounds(18,556,664,35); $window.Controls.Add($notice)
    $connect = Add-Button 'ذخیره و اتصال' 490 604 192
    $save = Add-Button 'فقط ذخیرهٔ مجوزها' 270 604 206
    $cancel = Add-Button 'بستن' 18 604 120
    $cancel.DialogResult = 'Cancel'; $window.CancelButton=$cancel
    try { $state.loaded = Open-Settings ($vault.GetValue('Connection')) } catch { $notice.Text='تنظیم‌های قبلی قابل خواندن نیستند.' }
    try { $state.paired = Open-Settings ($vault.GetValue('Bootstrap')) } catch {}
    if ($state.loaded) {
        $origin.Text=$state.loaded.siteOrigin; $state.bound=$state.loaded.siteOrigin
        $bridge.Text=[string]$state.loaded.bridgeKey; $token.Text=[string]$state.loaded.siteToken
        $remember.Checked=!!$state.loaded.bridgeKey
        $attended.Checked=$state.loaded.allowDeviceActions -eq $true; $desktop.Checked=$state.loaded.includeDesktop -eq $true
        foreach ($g in @($state.loaded.pathGrants)) { if ($g) { Set-Row $g } }
    } elseif ($state.paired) {
        $origin.Text=$state.paired.origin; $state.bound=$state.paired.origin
        $bridge.Text=$state.paired.bridgeKey; $token.Text=$state.paired.siteToken
        $remember.Checked=$true
    } else {
        # روی نصب شخصی ممکنه نشانی و توکن همین سایت قبلاً برای گوشی ذخیره شده باشه.
        $phone = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\Godpouri\PrivateConnections')
        if ($phone) {
            try {
                $paired = Open-Settings ($phone.GetValue('AndroidDevice20261128'))
                if ($paired) { $origin.Text=$paired.origin; $token.Text=$paired.siteToken; $state.bound=$paired.origin }
            } catch {} finally { $phone.Dispose() }
        }
    }
    $origin.Add_TextChanged({
        if ($state.bound -and $origin.Text.Trim().TrimEnd('/') -ine $state.bound) {
            $list.Items.Clear(); $bridge.Clear(); $token.Clear(); $state.bound=''; $remember.Checked=$false
            $desktop.Checked=$false; $attended.Checked=$false
        }
    })
    function Save-Connection([bool]$startNow) {
        try {
            $address=Origin-Of $origin.Text
            $keyText=$bridge.Text.Trim(); $tokenText=$token.Text.Trim()
            if ($startNow -and ($keyText -cnotmatch '^[a-f0-9]{64}$' -or $tokenText -cnotmatch '^[A-Za-z0-9_-]{20,160}$')) { throw 'کلید ویندوز و توکن همین سایت را وارد کن.' }
            $grants=@(foreach ($row in $list.Items) { $row.Tag })
            $config=@{siteOrigin=$address; bridgeKey=$keyText; siteToken=$tokenText; pathGrants=$grants; includeDesktop=$desktop.Checked; allowDeviceActions=$attended.Checked}
            if (($state.paired -and $address -ceq $state.paired.origin -and $keyText -ceq $state.paired.bridgeKey) -or
                ($state.loaded -and $state.loaded.keySlot -ceq 'personal' -and $address -ceq $state.loaded.siteOrigin -and $keyText -ceq $state.loaded.bridgeKey)) { $config.keySlot='personal' }
            $saved=$config.Clone()
            if (!$remember.Checked) { $saved.bridgeKey=''; $saved.siteToken='' }
            $secure=ConvertTo-SecureString ($saved | ConvertTo-Json -Depth 6 -Compress) -AsPlainText -Force
            try { $vault.SetValue('Connection',(ConvertFrom-SecureString $secure)) } finally { $secure.Dispose() }
            if ($state.paired) { $vault.DeleteValue('Bootstrap',$false); $state.loaded=[pscustomobject]$config }
            if ($startNow) { $state.config=$config; $window.DialogResult='OK'; $window.Close() }
            else { $notice.Text='مجوزهای این سایت ذخیره شد.' }
        } catch { $notice.Text=$_.Exception.Message }
    }
    $connect.Add_Click({ Save-Connection $true }); $save.Add_Click({ Save-Connection $false })
    [void]$window.ShowDialog()
    if ($state.config) { return $state.config }
} finally { $vault.Dispose(); $window.Dispose() }

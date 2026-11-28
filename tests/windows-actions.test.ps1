$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
Add-Type -Path (Join-Path $project 'WindowsFileIdentity.cs')
$tokens = $null
$errors = $null
$script = [Management.Automation.Language.Parser]::ParseFile((Join-Path $project 'windows-actions.ps1'), [ref]$tokens, [ref]$errors)
if ($errors.Count) { throw 'Windows helper did not parse' }
foreach ($part in $script.EndBlock.Statements) {
    if ($part -is [Management.Automation.Language.FunctionDefinitionAst]) {
        . ([ScriptBlock]::Create($part.Extent.Text))
    }
}

# اینجا فقط انتخاب‌ها ساختگی‌ان. خود خوندن، قفل، کپی و انتقال روی فایل موقت واقعی ویندوز انجام می‌شن.
function Pick-File { return $chosenFile }
function Pick-Folder { return $chosenFolder }
function Confirm-Action([string] $message) {
    Assert-ActionTime
    $script:lastReview = Format-ReviewText $message
}
function Require([bool] $condition, [string] $message) { if (!$condition) { throw $message } }

$area = Join-Path ([IO.Path]::GetTempPath()) ('godpouri-ops-' + [Guid]::NewGuid())
$chosenFolder = [IO.Directory]::CreateDirectory($area).FullName
$chosenFile = Join-Path $area 'دفترچه.txt'
$archive = Join-Path $area 'Archive'
$moved = Join-Path $archive 'دفترچه.txt'
$job = @{operation='create'; filename='دفترچه.txt'; encoding='utf8'; data='b25l'; until=[DateTimeOffset]::UtcNow.AddMinutes(2).ToUnixTimeMilliseconds()}
try {
    $null = Invoke-FileChoice
    Require ([IO.File]::ReadAllText($chosenFile) -ceq 'one') 'create failed'
    $job.operation = 'read'
    $job.length = 2
    $job.offset = 1
    $selected = Invoke-FileChoice
    Require ($selected.data -ceq 'bmU=' -and $selected.size -eq 3) 'read range failed'
    $job.operation = 'replace'
    $longText = ('ه' * 480) + "می‌رسد" + [char]0x202e + 'پایان'
    $job.data = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($longText))
    $null = Invoke-FileChoice
    Require ([IO.File]::ReadAllText($chosenFile) -ceq $longText) 'replace failed'
    Require ($script:lastReview.Contains('می‌رسد[U+202E]پایان')) 'complete visible review was missing'
    $job.operation = 'mkdir'
    $job.filename = 'Archive'
    $null = Invoke-FileChoice
    $job.operation = 'list'
    $listing = Invoke-FileChoice
    Require ($listing.entries.Count -eq 2) 'listing failed'
    $chosenFolder = $archive
    $job.operation = 'copy'
    $null = Invoke-FileChoice
    Require ([IO.File]::ReadAllText($moved) -ceq $longText) 'copy failed'
    [IO.File]::Delete($moved)
    $job.operation = 'move'
    $null = Invoke-FileChoice
    Require (([IO.File]::Exists($moved)) -and !([IO.File]::Exists($chosenFile))) 'native move failed'
    $chosenFile = $moved
    $job.operation = 'delete'
    $null = Invoke-FileChoice
    Require (!([IO.File]::Exists($moved))) 'native delete failed'
    [Console]::Write('{"verified":8}')
} finally {
    [IO.File]::Delete((Join-Path $area 'دفترچه.txt'))
    if ([IO.Directory]::Exists($archive)) {
        [IO.File]::Delete($moved)
        [IO.Directory]::Delete($archive)
    }
    [IO.Directory]::Delete($area)
}

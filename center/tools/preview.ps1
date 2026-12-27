param([switch]$SelfTest, [switch]$Demo)
$ErrorActionPreference = 'Stop'
$root = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
$exe = Join-Path $root 'islet.exe'
$sampleRoot = Join-Path $root 'IsletSamples'
$data = Join-Path $root $(if ($Demo) { '.islet-demo' } else { '.islet-data' })
$manifest = Join-Path $data 'devices.json'
$proc = $null; $code = 0; $password = $null; $freshInit = $false

$protectedPaths = @($data)
if ($Demo) { $protectedPaths += $sampleRoot }
foreach ($path in $protectedPaths) {
    $item = Get-Item -LiteralPath $path -Force -ErrorAction SilentlyContinue
    if ($null -ne $item -and
        (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0)) {
        throw "目录是重解析点，已停止使用 $path"
    }
}

function Get-PasswordBytes {
    [OutputType([byte[]])]
    param([Security.SecureString]$Secure)

    if ($Secure.Length -eq 0) {
        return ,([byte[]]::new(0))
    }

    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($Secure)
    $chars = [char[]]::new($Secure.Length)
    try {
        [Runtime.InteropServices.Marshal]::Copy($bstr, $chars, 0, $Secure.Length)
        [byte[]]$bytes = [Text.Encoding]::UTF8.GetBytes($chars)
        return ,$bytes
    } finally {
        [Array]::Clear($chars, 0, $chars.Length)
        [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
    }
}

function Test-PortFree([int]$Port) {
    $listener = New-Object Net.Sockets.TcpListener([Net.IPAddress]::Loopback, $Port)
    try { $listener.Start(); $true } catch { $false } finally { try { $listener.Stop() } catch { } }
}
function Start-Islet([string]$Arguments, [bool]$RedirectInput) {
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $exe; $info.Arguments = $Arguments
    $info.UseShellExecute = $false; $info.RedirectStandardInput = $RedirectInput
    [Diagnostics.Process]::Start($info)
}
function Test-Health {
    try {
        $request = [Net.HttpWebRequest]::Create('http://127.0.0.1:16212/api/health')
        $request.Proxy = $null; $request.Timeout = 2000
        $response = $request.GetResponse()
        $reader = New-Object IO.StreamReader($response.GetResponseStream())
        $json = $reader.ReadToEnd() | ConvertFrom-Json
        $reader.Close(); $response.Close()
        ($json.data.name -eq 'Folio') -and ($json.data.ready -eq $true)
    } catch { $false }
}
function New-Utf8File([string]$Path, [string]$Text) {
    $stream = [IO.File]::Open($Path, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
    try {
        $writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($false))
        try {
            $writer.Write($Text); $writer.Flush(); $stream.Flush($true)
        } finally { $writer.Dispose() }
    } finally { $stream.Dispose() }
}

try {
    if ($SelfTest -and $Demo) { throw '-Demo 与 -SelfTest 不能同时使用。' }
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) { throw "未找到 islet.exe：$exe" }
    $have = (Test-Path -LiteralPath (Join-Path $data 'accounts.db') -PathType Leaf) -and (Test-Path -LiteralPath $manifest -PathType Leaf)
    $needInit = -not $have
    if ($SelfTest) {
        if (Test-Path -LiteralPath $data) { throw '自检要求使用全新的目录。' }
    } elseif ($needInit -and (Test-Path -LiteralPath $data)) {
        if (-not (Test-Path -LiteralPath $data -PathType Container)) { throw '数据目录已存在但不是目录，已停止。' }
        if (@([IO.Directory]::EnumerateFileSystemEntries($data)).Count -ne 0) {
            throw '数据目录已有内容但缺少 accounts.db 或 devices.json，为避免覆盖或删除任何数据，已停止。'
        }
    }
    if ($Demo -and $needInit) {
        if (Test-Path -LiteralPath $sampleRoot) { throw "演示目录已存在于 $sampleRoot。为避免修改现有内容，已停止。" }
    }

    foreach ($port in 16212, 16213) {
        if (-not (Test-PortFree $port)) { throw "端口 $port 已被占用，未启动服务。" }
    }
    if ($SelfTest) {
        $random = [byte[]]::new(18)
        $rng = [Security.Cryptography.RNGCryptoServiceProvider]::new()
        try {
            $rng.GetBytes($random)
            $password = [Text.Encoding]::UTF8.GetBytes([Convert]::ToBase64String($random))
        } finally {
            $rng.Dispose()
            [Array]::Clear($random, 0, $random.Length)
        }
    } elseif ($needInit) {
        $valid = $false
        do {
            $secure = $null
            try {
                $secure = Read-Host '请为账号 admin 设置新密码（10 至 72 个 UTF-8 字节，输入不回显）' -AsSecureString
                $password = Get-PasswordBytes $secure
            } finally {
                if ($null -ne $secure) { $secure.Dispose() }
            }
            $valid = $password.Length -ge 10 -and $password.Length -le 72
            if (-not $valid) {
                Write-Host '密码长度不符合要求，请重新输入。' -ForegroundColor Yellow
                [Array]::Clear($password, 0, $password.Length)
                $password = $null
            }
        } while (-not $valid)
    }
    if ($needInit) {
        Write-Host "正在初始化数据目录 $data"
        try {
            $proc = Start-Islet ('init -data "' + $data + '" -admin admin') $true
            $buffer = [byte[]]::new($password.Length + 1)
            try {
                [Array]::Copy($password, 0, $buffer, 0, $password.Length)
                $buffer[$password.Length] = 10
                $proc.StandardInput.BaseStream.Write($buffer, 0, $buffer.Length)
            } finally {
                [Array]::Clear($buffer, 0, $buffer.Length)
                try { $proc.StandardInput.Close() } catch { }
            }
            $proc.WaitForExit()
        } finally {
            if ($null -ne $password) {
                [Array]::Clear($password, 0, $password.Length)
                $password = $null
            }
        }
        if ($proc.ExitCode -ne 0) { throw "初始化失败（退出码 $($proc.ExitCode)）。" }
        if (-not ((Test-Path -LiteralPath (Join-Path $data 'accounts.db') -PathType Leaf) -and (Test-Path -LiteralPath $manifest -PathType Leaf))) {
            throw '初始化后未生成 accounts.db 或 devices.json。'
        }
        $freshInit = $true
    }

    if ($Demo -and $freshInit) {
        if (Test-Path -LiteralPath $sampleRoot) {
            Write-Host '演示目录已存在，未导入、覆盖、删除或共享任何内容。' -ForegroundColor Yellow
        }
        else {
            $strictUtf8 = [Text.UTF8Encoding]::new($false, $true)
            $manifestText = [IO.File]::ReadAllText($manifest, $strictUtf8)
            $config = $manifestText | ConvertFrom-Json
            if ($null -eq $config -or $config -is [Array]) { throw 'devices.json 不是有效的配置对象，未修改任何文件。' }
            foreach ($name in 'Cache', 'IntervalSeconds', 'Devices') {
                if ($null -eq $config.PSObject.Properties[$name]) { throw "devices.json 缺少 $name，未修改任何文件。" }
            }
            $devices = $config.PSObject.Properties['Devices'].Value
            if (-not ($devices -is [Array]) -or $devices.Length -ne 0) {
                throw 'devices.json 的 Devices 不是空数组，未创建或导入示例。'
            }
            $work = Join-Path $sampleRoot 'Workspace'
            $archive = Join-Path $sampleRoot 'Archive'
            $project = Join-Path $work '项目'
            New-Item -ItemType Directory -Path $sampleRoot -ErrorAction Stop | Out-Null
            New-Item -ItemType Directory -Path $work -ErrorAction Stop | Out-Null
            New-Item -ItemType Directory -Path $archive -ErrorAction Stop | Out-Null
            New-Item -ItemType Directory -Path $project -ErrorAction Stop | Out-Null
            New-Utf8File (Join-Path $work '.cloudreve-device-id') 'demo-work'
            New-Utf8File (Join-Path $archive '.cloudreve-device-id') 'demo-archive'
            New-Utf8File (Join-Path $project '工作区示例.txt') '这是书匣的可读写示例文件，仅用于本机体验。'
            New-Utf8File (Join-Path $archive '归档示例.txt') '这是书匣的只读归档示例文件，仅用于本机体验。'
            if ([IO.File]::ReadAllText($manifest, $strictUtf8) -cne $manifestText) {
                throw 'devices.json 在导入前发生变化，未替换配置。'
            }
            $config.Devices = @(
                [pscustomobject]([ordered]@{ ID = 'demo-work'; Name = '示例 · 工作区'; Root = $work; Writable = $true }),
                [pscustomobject]([ordered]@{ ID = 'demo-archive'; Name = '示例 · 归档'; Root = $archive; Writable = $false })
            )
            $temporary = Join-Path $data ('.' + [guid]::NewGuid().ToString('N') + '.tmp')
            New-Utf8File $temporary ($config | ConvertTo-Json -Depth 10)
            do {
                $backup = Join-Path $data ('.' + [guid]::NewGuid().ToString('N') + '.bak')
            } while (Test-Path -LiteralPath $backup)
            [IO.File]::Replace($temporary, $manifest, $backup)
            Write-Host "演示目录 $sampleRoot" -ForegroundColor Cyan
            Write-Host '容量取自同一底层磁盘，两个示例目录（Workspace 可读写、Archive 只读）仅用于本机体验，请勿放入私密内容。' -ForegroundColor Yellow
        }
    }
    elseif ($Demo) {
        Write-Host '演示模式已重新开启，未创建或导入示例。' -ForegroundColor Yellow
    }

    $proc = Start-Islet ('serve -data "' + $data + '" -listen 127.0.0.1:16212 -link 127.0.0.1:16213') $false
    $ready = $false; $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Date) -lt $deadline) {
        if ($proc.HasExited) { throw "islet.exe 意外退出（退出码 $($proc.ExitCode)）。" }
        if (Test-Health) { $ready = $true; break }
        Start-Sleep -Milliseconds 300
    }
    if (-not $ready) { throw '等待健康检查超时，未打开浏览器。' }
    if ($SelfTest) {
        Write-Host '自检通过，健康检查返回 Folio ready=true。' -ForegroundColor Green
    } else {
        Write-Host ''
        Write-Host '从浏览器访问书匣 http://127.0.0.1:16212/' -ForegroundColor Green
        Write-Host ("请使用账号 admin 登录，密码为" + $(if ($needInit) { '刚才设置的密码' } else { '首次运行时设置的密码' }) + '。')
        Write-Host '回到本窗口按 Enter 键即可停止本次启动的 islet.exe。'
        Start-Process 'http://127.0.0.1:16212/'
        Read-Host '按 Enter 键停止服务并退出' | Out-Null
    }
} catch {
    Write-Host ("启动失败，" + $_.Exception.Message) -ForegroundColor Red
    $code = 1
} finally {
    if ($proc) { try { if (-not $proc.HasExited) { $proc.Kill(); $proc.WaitForExit(5000) | Out-Null } } catch { } }
}
exit $code

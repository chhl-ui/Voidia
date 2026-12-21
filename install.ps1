param(
  [switch]$DryRun,
  [switch]$SkipKey,
  [switch]$NoShortcut,
  [switch]$NoLaunch,
  [switch]$NonInteractive
)

$ErrorActionPreference = 'Stop'

# Resolve bundle directories relative to this script (portable to any folder).
$RootDir = (Resolve-Path -LiteralPath $PSScriptRoot).Path
$SystemDir = Join-Path $RootDir 'voidia-system'
$DesktopDir = Join-Path $RootDir 'voidia-desktop'
$DataDir = Join-Path $RootDir 'voidia-data'
$WorkspaceDir = Join-Path $RootDir 'voidia-workspace'
$LauncherCmd = Join-Path $DesktopDir 'voidia-desktop.cmd'
$IconPath = Join-Path $DesktopDir 'assets\voidia.ico'

function Write-Step([string]$Msg) {
  Write-Host ''
  Write-Host ('[Voidia] ' + $Msg) -ForegroundColor Cyan
}

function Write-Ok([string]$Msg) {
  Write-Host ('  [OK] ' + $Msg) -ForegroundColor Green
}

function Write-Warn([string]$Msg) {
  Write-Host ('  [!]  ' + $Msg) -ForegroundColor Yellow
}

function Ask-YesNo([string]$Prompt, [bool]$DefaultYes = $true) {
  if ($NonInteractive) { return $DefaultYes }
  $hint = if ($DefaultYes) { '[Y/n]' } else { '[y/N]' }
  $ans = Read-Host ('  ' + $Prompt + ' ' + $hint)
  if ([string]::IsNullOrWhiteSpace($ans)) { return $DefaultYes }
  return $ans.Trim().ToLowerInvariant() -in @('y', 'yes')
}

function Run-Step([string]$WorkDir, [string]$Exe, [string[]]$ArgList, [string]$Label) {
  if ($DryRun) {
    Write-Ok ('(DryRun) ' + $Label + ' -> ' + $WorkDir + ': ' + $Exe + ' ' + ($ArgList -join ' '))
    return
  }
  Push-Location -LiteralPath $WorkDir
  try {
    & $Exe @ArgList
    if ($LASTEXITCODE -ne 0) {
      throw ($Label + ' failed (exit code ' + $LASTEXITCODE + ')')
    }
    Write-Ok $Label
  } finally {
    Pop-Location
  }
}

Write-Host '================================================' -ForegroundColor DarkCyan
Write-Host '   空想 (Voidia) 一键安装程序' -ForegroundColor White
Write-Host ('   安装目录: ' + $RootDir) -ForegroundColor Gray
Write-Host '================================================' -ForegroundColor DarkCyan

# 0. Sanity-check bundle layout
foreach ($dir in @($SystemDir, $DesktopDir, $DataDir, $WorkspaceDir)) {
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
    throw ('缺少必要目录: ' + $dir)
  }
}

# 1. Check Node.js >= 24
Write-Step '1/6 检查运行环境 (Node.js 24+)'
$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
$nodeMajor = 0
if ($nodeCmd) {
  $nodeVerRaw = (& node -v 2>$null).Trim()
  if ($nodeVerRaw -match '^v(\d+)\.') {
    $nodeMajor = [int]$Matches[1]
  }
}

if ($nodeMajor -lt 24) {
  Write-Warn ('需要 Node.js 24 或更高版本（当前: ' + $(if ($nodeCmd) { $nodeVerRaw } else { '未安装' }) + '）。')
  $winget = Get-Command winget -ErrorAction SilentlyContinue
  if ($winget -and -not $DryRun -and (Ask-YesNo '是否尝试通过 winget 安装 OpenJS.NodeJS.LTS？' $true)) {
    & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
      throw 'winget 安装 Node.js 失败，请前往 https://nodejs.org 手动安装 Node.js 24+ 后重跑 install.cmd。'
    }
    # Refresh PATH for current session
    $env:PATH = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    $nodeVerRaw = if ($nodeCmd) { (& node -v 2>$null).Trim() } else { '' }
    if ($nodeVerRaw -notmatch '^v(\d+)\.' -or [int]$Matches[1] -lt 24) {
      throw 'Node.js 已安装，请重新打开或重跑 install.cmd 以加载新 PATH。'
    }
    Write-Ok ('Node.js 就绪: ' + $nodeVerRaw)
  } elseif ($DryRun) {
    Write-Warn '(DryRun) 跳过 Node.js 安装'
  } else {
    throw '请先安装 Node.js 24+ (https://nodejs.org)，再双击 install.cmd。'
  }
} else {
  Write-Ok ('Node.js ' + $nodeVerRaw)
}

$npmCmd = if ($IsWindows -or $env:OS -eq 'Windows_NT') { 'npm.cmd' } else { 'npm' }

# 2. Install voidia-system dependencies
Write-Step '2/6 安装核心依赖 (voidia-system)'
Run-Step -WorkDir $SystemDir -Exe $npmCmd -ArgList @('ci', '--no-audit', '--no-fund') -Label 'voidia-system npm ci'

# 3. Install voidia-desktop dependencies and build
Write-Step '3/6 安装桌面端依赖并构建 (voidia-desktop)'
Run-Step -WorkDir $DesktopDir -Exe $npmCmd -ArgList @('ci', '--no-audit', '--no-fund') -Label 'voidia-desktop npm ci'
Run-Step -WorkDir $DesktopDir -Exe $npmCmd -ArgList @('run', 'build') -Label 'voidia-desktop npm run build'

# 4. Initialize config templates (never overwrite existing files)
Write-Step '4/6 初始化配置模板 (voidia-data)'
$templates = @(
  @{ Src = 'voidia.config.example.json'; Dst = 'voidia.config.json' },
  @{ Src = 'model-profile.example.json'; Dst = 'model-profile.json' }
)
foreach ($t in $templates) {
  $srcPath = Join-Path $DataDir $t.Src
  $dstPath = Join-Path $DataDir $t.Dst
  if (Test-Path -LiteralPath $dstPath) {
    Write-Ok ('已存在，保留: ' + $t.Dst)
  } elseif (Test-Path -LiteralPath $srcPath) {
    if ($DryRun) {
      Write-Ok ('(DryRun) 复制模板: ' + $t.Src + ' -> ' + $t.Dst)
    } else {
      Copy-Item -LiteralPath $srcPath -Destination $dstPath
      Write-Ok ('已创建: ' + $t.Dst)
    }
  } else {
    Write-Warn ('未找到模板: ' + $t.Src)
  }
}

# 5. Optional API key setup
Write-Step '5/6 配置模型 API Key（可选）'
$secretsDir = Join-Path $DataDir 'secrets'
$keyPath = Join-Path $secretsDir 'deepseek.key'
if ($SkipKey -or $NonInteractive) {
  Write-Ok '已跳过密钥交互（稍后可运行 voidia-system\npm run secret:set 或编辑 voidia-data\secrets\deepseek.key）'
} elseif (Test-Path -LiteralPath $keyPath) {
  Write-Ok '检测到已有 voidia-data\secrets\deepseek.key，保持不变'
} else {
  Write-Host '  直接回车可跳过；推荐使用 DeepSeek API Key，也可稍后在 voidia-system 运行 npm run secret:set 存入系统凭据管理器。' -ForegroundColor Gray
  $sec = Read-Host '  请输入 DeepSeek API Key（输入时隐藏）' -AsSecureString
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
  try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
  } finally {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr)
  }
  if (-not [string]::IsNullOrWhiteSpace($plain)) {
    if ($DryRun) {
      Write-Ok '(DryRun) 将写入 voidia-data\secrets\deepseek.key'
    } else {
      New-Item -ItemType Directory -Force -Path $secretsDir | Out-Null
      [System.IO.File]::WriteAllText($keyPath, $plain.Trim(), [System.Text.Encoding]::ASCII)
      Write-Ok '已写入 voidia-data\secrets\deepseek.key'
    }
  } else {
    Write-Ok '已跳过密钥配置（启动后仍可随时补配）'
  }
}

# 6. Create Desktop shortcut
Write-Step '6/6 创建桌面快捷方式 (Voidia.lnk)'
if ($NoShortcut) {
  Write-Ok '已按参数跳过快捷方式创建'
} elseif ($DryRun) {
  $desk = [Environment]::GetFolderPath('Desktop')
  Write-Ok ('(DryRun) 将创建: ' + (Join-Path $desk 'Voidia.lnk') + ' -> ' + $LauncherCmd + ' (图标: ' + $IconPath + ')')
} else {
  $createLnk = if ($NonInteractive) { $true } else { Ask-YesNo '是否在桌面创建 Voidia 快捷方式？' $true }
  if ($createLnk) {
    $desk = [Environment]::GetFolderPath('Desktop')
    $lnkPath = Join-Path $desk 'Voidia.lnk'
    $ws = New-Object -ComObject WScript.Shell
    $sc = $ws.CreateShortcut($lnkPath)
    $sc.TargetPath = $LauncherCmd
    $sc.Arguments = ''
    $sc.WorkingDirectory = $DesktopDir
    if (Test-Path -LiteralPath $IconPath) {
      $sc.IconLocation = $IconPath + ',0'
    }
    $sc.Description = 'Voidia Workspace'
    $sc.Save()
    Write-Ok ('已创建桌面快捷方式: ' + $lnkPath)
  } else {
    Write-Ok '已跳过创建快捷方式'
  }
}

Write-Host ''
Write-Host '================================================' -ForegroundColor DarkGreen
Write-Host '   安装完成！' -ForegroundColor Green
Write-Host ('   桌面端启动: ' + $LauncherCmd) -ForegroundColor White
Write-Host ('   命令行启动: ' + (Join-Path $SystemDir 'voidia-chat.cmd')) -ForegroundColor White
Write-Host ('   数据目录  : ' + $DataDir) -ForegroundColor Gray
Write-Host ('   工作目录  : ' + $WorkspaceDir) -ForegroundColor Gray
Write-Host '================================================' -ForegroundColor DarkGreen

if (-not $DryRun -and -not $NoLaunch -and -not $NonInteractive) {
  if (Ask-YesNo '是否现在启动 Voidia 桌面端？' $true) {
    Start-Process -FilePath $LauncherCmd -WorkingDirectory $DesktopDir
  }
}

# 推送到 GitHub（免交互弹窗版）
#
# 用法一：直接传 Token（推荐，服务器/远程桌面环境不会弹窗失败）
#   .\push-github.ps1 -Repo "canfeng6666/dsh-windows-server" -Token "ghp_xxxxxxxx"
#
# 用法二：不带 Token，由 Git 自己弹窗询问
#   .\push-github.ps1 -Repo "canfeng6666/dsh-windows-server"

param(
  [Parameter(Mandatory = $true)]
  [string]$Repo,
  [string]$Token = '',
  [string]$Branch = 'main',
  [string]$Proxy = 'http://127.0.0.1:7897'
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

if (-not (Test-Path '.git')) {
  Write-Host '[错误] 当前目录不是 git 仓库' -ForegroundColor Red
  exit 1
}

# ── 1. 有未提交改动就先提醒 ──
$dirty = git status --porcelain
if ($dirty) {
  Write-Host '[提示] 存在未提交改动：' -ForegroundColor Yellow
  git status --short
  $ans = Read-Host '是否先提交？(y/N)'
  if ($ans -eq 'y') {
    $msg = Read-Host '提交说明'
    if (-not $msg) { $msg = 'update' }
    git add -A
    git commit -m $msg
  }
}

# ── 2. 代理（这台机器直连 GitHub 不通）──
if ($Proxy) {
  git config --local http.proxy $Proxy
  git config --local https.proxy $Proxy
  Write-Host "[信息] 已为本仓库设置代理 $Proxy" -ForegroundColor Cyan
}

# ── 3. 设置 remote ──
$pushUrl = if ($Token) {
  # Token 内嵌进 URL，避免 Git 弹窗
  "https://$Token@github.com/$Repo.git"
} else {
  "https://github.com/$Repo.git"
}

$existing = git remote get-url origin 2>$null
if ($existing) {
  git remote set-url origin $pushUrl
} else {
  git remote add origin $pushUrl
}
Write-Host "[信息] remote → https://github.com/$Repo.git" -ForegroundColor Cyan

# ── 4. 推送 ──
Write-Host ''
Write-Host "正在推送 $Branch 分支 ..." -ForegroundColor Yellow
Write-Host ''

if ($Token) {
  $env:GIT_TERMINAL_PROMPT = '0'
  git push -u origin $Branch 2>&1
  $code = $LASTEXITCODE
  # 推送完成后把 Token 从 remote URL 里抹掉，避免明文留在 .git/config
  git remote set-url origin "https://github.com/$Repo.git"
  Write-Host '[信息] 已从 remote URL 移除 Token' -ForegroundColor Cyan
} else {
  git push -u origin $Branch 2>&1
  $code = $LASTEXITCODE
}

Write-Host ''
if ($code -eq 0) {
  Write-Host "[完成] https://github.com/$Repo" -ForegroundColor Green
} else {
  Write-Host '[失败] 常见原因：' -ForegroundColor Red
  Write-Host '  · Token 没勾 repo 权限，或已过期' -ForegroundColor Red
  Write-Host '  · 仓库不存在（先去网页 Create repository，不要初始化 README）' -ForegroundColor Red
  Write-Host '  · 代理没开（本机直连 GitHub 不通，需 127.0.0.1:7897）' -ForegroundColor Red
  exit 1
}

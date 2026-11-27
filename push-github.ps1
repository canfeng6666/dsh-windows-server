# 推送到 GitHub 的一键脚本
#
# 用法：
#   .\push-github.ps1 -Repo "你的用户名/仓库名"
#
# 首次运行会让你输入 GitHub 用户名和 Personal Access Token。
# Token 在 https://github.com/settings/tokens 创建，勾选 repo 权限。

param(
  [Parameter(Mandatory = $true)]
  [string]$Repo,                     # 例：octocat/dsh-public-gate
  [string]$Branch = 'main'
)

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# ── 1. 检查是否是 git 仓库 ──
if (-not (Test-Path '.git')) {
  Write-Host '[错误] 当前目录不是 git 仓库' -ForegroundColor Red
  exit 1
}

# ── 2. 检查是否有未提交改动 ──
$dirty = git status --porcelain
if ($dirty) {
  Write-Host '[提示] 有未提交的改动：' -ForegroundColor Yellow
  git status --short
  $ans = Read-Host '要先提交吗？(y/N)'
  if ($ans -eq 'y') {
    $msg = Read-Host '提交说明'
    if (-not $msg) { $msg = 'update' }
    git add -A
    git commit -m $msg
  }
}

# ── 3. 设置或更新 remote ──
$remote = git remote get-url origin 2>$null
if ($remote) {
  Write-Host "[信息] 已有 remote: $remote" -ForegroundColor Cyan
  $ans = Read-Host "改成 https://github.com/$Repo.git ？(y/N)"
  if ($ans -eq 'y') {
    git remote set-url origin "https://github.com/$Repo.git"
  }
} else {
  git remote add origin "https://github.com/$Repo.git"
  Write-Host "[信息] 已设置 remote: https://github.com/$Repo.git" -ForegroundColor Cyan
}

# ── 4. 推送 ──
Write-Host ''
Write-Host '即将推送。GitHub 已不支持密码认证，需要 Personal Access Token。' -ForegroundColor Yellow
Write-Host '  Token 创建地址: https://github.com/settings/tokens' -ForegroundColor Yellow
Write-Host '  勾选权限: repo（完整仓库访问）' -ForegroundColor Yellow
Write-Host ''
Write-Host "  用户名处填 GitHub 用户名，密码处粘贴 Token。" -ForegroundColor Yellow
Write-Host ''

git push -u origin $Branch

if ($LASTEXITCODE -eq 0) {
  Write-Host ''
  Write-Host "[完成] 已推送到 https://github.com/$Repo" -ForegroundColor Green
} else {
  Write-Host ''
  Write-Host '[失败] 推送未成功，常见原因：' -ForegroundColor Red
  Write-Host '  · 仓库还没在 GitHub 上创建 → 先去网页 Create repository（不要勾选初始化 README）' -ForegroundColor Red
  Write-Host '  · Token 没勾 repo 权限，或已过期' -ForegroundColor Red
  Write-Host '  · 用户名/Token 输入错误' -ForegroundColor Red
  exit 1
}

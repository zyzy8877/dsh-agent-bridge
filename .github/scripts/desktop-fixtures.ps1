$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw '只在一次性托管运行器上准备测试应用' }
$tools = Join-Path $env:RUNNER_TEMP 'bridge-test-apps'
New-Item -ItemType Directory -Path $tools | Out-Null

# 固定官方更新源和客户端清单中的摘要。只安装到本次作业，下载失败时不回退到未知版本。
function Get-VerifiedApp([string]$Url, [string]$Path, [string]$Sha256) {
    curl --fail --silent --show-error --location --proto '=https' --retry 3 --max-time 360 --output $Path $Url
    if ($LASTEXITCODE -ne 0) { throw '无法获取测试程序' }
    if ((Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash -ne $Sha256) { throw '测试程序的 SHA-256 不符' }
}

$dsh = 'https://download.deepseek.com/dsh-desk/bin'
$codex = 'https://github.com/openai/codex/releases/download/rust-v0.180.0'
$claude = 'https://downloads.claude.ai/claude-code-releases/2.1.358'
if ($IsWindows) {
    $platform = 'win-x64'
    $ext = 'exe'
    $expected = 'eswAw7EoxHDXS002MVh/NzZAjfIYPGiaDCxJ3ElzQepsGsalbQHPbVnB/dsrl9Q9tGTtXZGaHKFR2yR52FpKVQ=='
} elseif ($IsMacOS) {
    $platform = 'mac-arm64'
    $ext = 'zip'
    $expected = 'p9yIGtX8RTqhu/aSatb55ZSbPhNqAr4bCnygUV6g9k7envuYIW+6Tl4peMRiC0dUBZYQ2edYFZ3WturyrBILyw=='
} else { throw '需要 macOS 或 Windows' }

$archive = Join-Path $tools "desktop.$ext"
curl --fail --silent --show-error --location --proto '=https' --retry 3 --max-time 360 --output $archive "$dsh/$platform/stable/deepseek-harness-0.4.0-rc.1-$platform.$ext"
if ($LASTEXITCODE -ne 0) { throw 'DSH 桌面包下载失败' }
if ((Get-FileHash -LiteralPath $archive -Algorithm SHA512).Hash -ne [Convert]::ToHexString([Convert]::FromBase64String($expected))) {
    throw 'DSH 桌面包校验失败'
}

if ($IsWindows) {
    $folder = Join-Path $env:LOCALAPPDATA 'Programs/DeepSeek Harness'
    $installer = Start-Process -FilePath $archive -ArgumentList "/S /D=$folder" -Wait -PassThru
    if ($installer.ExitCode -ne 0) { throw 'DSH 安装失败' }
    $desktop = Join-Path $folder 'DeepSeek Harness.exe'
    $codexBin = Join-Path $tools 'codex.exe'
    $claudeBin = Join-Path $tools 'claude.exe'
    Get-VerifiedApp "$codex/codex-x86_64-pc-windows-msvc.exe" $codexBin '1ced3037c27ab68bd7e53e7ef5801293fea743ec7474b6318d2788c8d0bbf9a2'
    Get-VerifiedApp "$claude/win32-x64/claude.exe" $claudeBin '3aa9da6362ba934b2fd096415918aab8281aa8c9d0fd03341477de9fbfaf5454'
} else {
    sudo ditto -x -k $archive /Applications
    if ($LASTEXITCODE -ne 0) { throw 'DSH 解压失败' }
    $desktop = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
    $bundle = Join-Path $tools 'codex.tar.gz'
    $codexBin = Join-Path $tools 'codex-aarch64-apple-darwin'
    $claudeBin = Join-Path $tools 'claude'
    Get-VerifiedApp "$codex/codex-aarch64-apple-darwin.tar.gz" $bundle '831d567bcae971710c6f8ea876dc25c386d25b1f4c9149fad421e506ab5ade8a'
    tar -xzf $bundle -C $tools
    if ($LASTEXITCODE -ne 0) { throw 'Codex 解压失败' }
    Get-VerifiedApp "$claude/darwin-arm64/claude" $claudeBin '82c0947e258f28cc8531d6d37fb367f06f2731c9bc06368a54038250c34b8d89'
    chmod +x $codexBin $claudeBin
    if ($LASTEXITCODE -ne 0) { throw '无法设置客户端可执行权限' }
}
foreach ($binary in @($desktop, $codexBin, $claudeBin)) {
    if (!(Test-Path -LiteralPath $binary -PathType Leaf)) { throw "未找到测试程序 $(Split-Path $binary -Leaf)" }
}
"DSH_BRIDGE_EXECUTABLE=$desktop" >> $env:GITHUB_ENV
"BRIDGE_TEST_CODEX=$codexBin" >> $env:GITHUB_ENV
"BRIDGE_TEST_CLAUDE=$claudeBin" >> $env:GITHUB_ENV
Set-Clipboard -Value 'https://github.com/chengzyzy/dsh-agent-bridge'

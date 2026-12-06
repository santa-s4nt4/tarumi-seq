# Windows PowerShell 5.1 and later. A private Node runtime is used if needed.
& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    $installDir = if ($env:OMMF_INSTALL_DIR) { $env:OMMF_INSTALL_DIR } else { Join-Path $HOME 'tarumi-ommf' }
    $scratch = Join-Path ([IO.Path]::GetTempPath()) ('tarumi-ommf-' + [Guid]::NewGuid().ToString('N'))
    $oldPath = $env:PATH
    $oldTls = [Net.ServicePointManager]::SecurityProtocol
    try {
        [Net.ServicePointManager]::SecurityProtocol = $oldTls -bor [Net.SecurityProtocolType]::Tls12
        [IO.Directory]::CreateDirectory($scratch) | Out-Null
        $node = (Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1).Source
        $compatible = $false
        if ($node) {
            $version = & $node --version
            if ($version -match '^v(\d+\.\d+\.\d+)$' -and [version]$Matches[1] -ge [version]'22.12.0') {
                $systemNode = & $node -p 'process.execPath'
                $npmCli = Join-Path (Split-Path -Parent $systemNode) 'node_modules/npm/bin/npm-cli.js'
                if (Test-Path -LiteralPath $npmCli -PathType Leaf) { $compatible = $true; $node = $systemNode }
            }
        }
        if (!$compatible) {
            $arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
            switch ($arch) {
                'AMD64' {
                    $platform = 'x64'
                    $sha = '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3'
                }
                'ARM64' {
                    $platform = 'arm64'
                    $sha = 'c1856817f611738c77534efbff8a5a17990593eab24046bc8d2c23a77a160d13'
                }
                default { throw "A 64-bit Intel/AMD or ARM Windows PC is required (detected $arch)." }
            }
            $bundle = "node-v22.23.5-win-$platform"
            $cache = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'tarumi-ommf'
            $runtime = Join-Path $cache $bundle
            $node = Join-Path $runtime 'node.exe'
            if (!(Test-Path -LiteralPath $node -PathType Leaf)) {
                Write-Host "Installing Node.js 22.23.5 ($platform) for this user..."
                [IO.Directory]::CreateDirectory($cache) | Out-Null
                $zip = Join-Path $scratch 'node.zip'
                Invoke-WebRequest -UseBasicParsing -Uri "https://nodejs.org/dist/v22.23.5/$bundle.zip" -OutFile $zip
                if ((Get-FileHash -Algorithm SHA256 -LiteralPath $zip).Hash -ne $sha) { throw 'Node.js download failed its checksum.' }
                $stage = Join-Path $cache ('.setup-' + [Guid]::NewGuid().ToString('N'))
                try {
                    Expand-Archive -LiteralPath $zip -DestinationPath $stage
                    try { [IO.Directory]::Move((Join-Path $stage $bundle), $runtime) }
                    catch { if (!(Test-Path -LiteralPath $node -PathType Leaf)) { throw } }
                } finally {
                    if (Test-Path -LiteralPath $stage) { Remove-Item -LiteralPath $stage -Recurse -Force }
                }
            }
        }
        $env:PATH = (Split-Path -Parent $node) + [IO.Path]::PathSeparator + $oldPath
        $setup = Join-Path $installDir 'app/scripts/install-ommf.mjs'
        if ($env:OMMF_UPDATE -eq '1' -or !(Test-Path -LiteralPath $setup -PathType Leaf)) {
            $setup = Join-Path $scratch 'install-ommf.mjs'
            $url = 'https://raw.githubusercontent.com/santa-s4nt4/tarumi-seq/main/scripts/install-ommf.mjs'
            Invoke-WebRequest -UseBasicParsing -Uri $url -OutFile $setup
        }
        & $node $setup
        if ($LASTEXITCODE -ne 0) { throw "OMMF exited with code $LASTEXITCODE." }
    } finally {
        $env:PATH = $oldPath
        [Net.ServicePointManager]::SecurityProtocol = $oldTls
        if (Test-Path -LiteralPath $scratch) { Remove-Item -LiteralPath $scratch -Recurse -Force }
    }
}

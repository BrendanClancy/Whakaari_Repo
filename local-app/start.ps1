param([switch]$PasswordFromClipboard)

$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath $PSScriptRoot
try {
    if (!(Test-Path -LiteralPath 'node_modules/mysql2/package.json') -or
        !(Test-Path -LiteralPath 'node_modules/nodemailer/package.json')) {
        npm.cmd install --ignore-scripts --no-audit --no-fund
        if ($LASTEXITCODE -ne 0) { throw 'The app dependencies could not be installed.' }
    }

    if (!$PasswordFromClipboard) {
        node --env-file-if-exists=.env.contact -e "process.exit((Number(process.env.MYSQL_PORT) === 3307 ? process.env.MYSQL_XAMPP_PASSWORD : process.env.MYSQL_USER_PASSWORD) ? 0 : 1)"
        if ($LASTEXITCODE -eq 0) {
            node --env-file-if-exists=.env.contact server.mjs
            exit $LASTEXITCODE
        }
    }

    if ($PasswordFromClipboard) {
        $passwordText = Get-Clipboard -Raw
    } else {
        $password = Read-Host 'Paste the MySQL password for whakaari_app' -AsSecureString
        $pointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($password)
        try {
            $passwordText = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($pointer)
        } finally {
            [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($pointer)
            $password.Dispose()
        }
    }

    if ([string]::IsNullOrEmpty($passwordText) -or $passwordText -match '[\r\n]') {
        throw 'Copy only the MySQL password cell, without the header or a line break.'
    }
    $passwordInput = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($passwordText))
    Remove-Variable passwordText
    $passwordInput | node --env-file-if-exists=.env.contact server.mjs --password-stdin
    if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
} finally {
    Remove-Variable passwordText,passwordInput -ErrorAction SilentlyContinue
    Pop-Location
}

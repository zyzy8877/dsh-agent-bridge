param(
    [Parameter(Mandatory = $true)]
    [string]$TargetPath
)

$ErrorActionPreference = 'Stop'
try {
    $security = Get-Acl -LiteralPath $TargetPath
    $current = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $ownerRead = $false
    $unexpected = 0
    $rules = $security.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
    foreach ($rule in $rules) {
        if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
        if (([int]$rule.FileSystemRights -band 1) -eq 0) { continue }
        $who = $rule.IdentityReference.Value
        if ($who -eq $current) { $ownerRead = $true }
        elseif ($who -notin @('S-1-5-18', 'S-1-5-32-544')) { $unexpected++ }
    }
    [pscustomobject]@{ current = $ownerRead; extra = $unexpected } | ConvertTo-Json -Compress
}
catch {
    # 不返回路径、账户或原始错误消息，只提供脚本行号和异常类型。
    [pscustomobject]@{ failure = $_.Exception.GetType().Name; line = $_.InvocationInfo.ScriptLineNumber } | ConvertTo-Json -Compress
    exit 1
}

import { assertHarnessStopped, completeInstallation, installRestoredCode, installRestoredExitCode } from './profile-backup.mjs';

// 安装步骤强制验证命名与绑定，不提供跳过开关。安装器自身的故障注入回归在开发时跑（pnpm run test:upgrade），
// 它验证的是安装器代码，装同一份代码时重跑不会得到新的结论。
await assertHarnessStopped();
try {
  const { backup } = await import('./install-checked-package.mjs');
  await completeInstallation(backup);
  console.log('插件安装完成，保护配置与状态未变。备份位于 ' + backup);
  console.log('READY_TO_START_HARNESS: 安装文件已就绪，现在可重新打开 Harness 完成生效核验。');
  console.log('打开 Harness 后运行 scripts/verify-install.mjs，核验实际版本、构建指纹和 MCP。');
} catch (fault) {
  if (fault.code !== installRestoredCode) throw fault;
  console.error(fault.message);
  process.exitCode = installRestoredExitCode;
}

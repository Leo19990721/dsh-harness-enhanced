// Windows PowerShell can exit 0 without executing -File under DETACHED_PROCESS.
// Detach Node instead. Keep both PS pipes open after the Desktop Host exits.
const { spawn } = require('node:child_process');
const { join } = require('node:path');
const { ELECTRON_RUN_AS_NODE: _electron, ...env } = process.env;
const child = spawn(join(env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'), [
  '-NoProfile', '-NonInteractive', '-File', join(__dirname, 'desktop-restart.ps1'), '-HostProcess', String(process.ppid),
  ...(process.argv[2] === '--managed-quit' ? ['-ManagedQuit'] : []),
], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
const stop = () => child.stdin.destroy();
child.on('error', () => process.exit(1));
child.on('close', code => process.exit(code ?? 1));
child.stdin.on('error', stop);
process.stdin.on('error', stop);
process.stdout.on('error', stop);
process.stdin.pipe(child.stdin);
child.stdout.on('data', bytes => { if (!process.stdout.destroyed) process.stdout.write(bytes); });

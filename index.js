#!/usr/bin/env node
const { spawn } = require('node:child_process');

let electron;
try {
  electron = require('electron');
} catch (error) {
  console.error('Could not load Electron. Run npm install in this app folder first.');
  process.exit(1);
}

// Use this app's folder even when launched from a different working directory.
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electron, [__dirname, ...process.argv.slice(2)], {
  cwd: __dirname,
  env,
  stdio: 'inherit',
});
let closed = false;
child.on('error', (error) => {
  console.error('Could not launch the clock: ' + error.message);
  process.exitCode = 1;
});
child.on('close', (code, signal) => {
  closed = true;
  process.exitCode = code ?? (signal === 'SIGINT' || signal === 'SIGTERM' ? 0 : 1);
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    if (!closed) child.kill(signal);
  });
}

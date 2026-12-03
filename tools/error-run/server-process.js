// Start a chat server as a separate process and stop it the two ways the
// error scenario needs (#26): Ctrl+C (E6, the server shuts down cleanly) and
// a hard kill (E7, no shutdown code runs at all).
//
// Ctrl+C on Windows: Node cannot deliver SIGINT to another process there
// (child.kill('SIGINT') terminates it outright), so the server is started in
// its own hidden console window and a real console Ctrl+C event is sent to
// that console, exactly what pressing Ctrl+C in the server's window does.

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep } from '../lib/chat-client.js';

const SERVER = fileURLToPath(new URL('../../server/index.js', import.meta.url));
const WINDOWS = process.platform === 'win32';

/** Run a PowerShell snippet and return its output. */
function powershell(script) {
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
  }).trim();
}

// kernel32 functions for the console Ctrl+C on Windows.
const KERNEL32 = `Add-Type -Namespace ChatTest -Name Console -MemberDefinition @'
[DllImport("kernel32.dll")] public static extern bool FreeConsole();
[DllImport("kernel32.dll")] public static extern bool AttachConsole(uint pid);
[DllImport("kernel32.dll")] public static extern bool SetConsoleCtrlHandler(System.IntPtr h, bool add);
[DllImport("kernel32.dll")] public static extern bool GenerateConsoleCtrlEvent(uint ev, uint group);
'@`;

const quote = (s) => `'${s.replace(/'/g, "''")}'`;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class ServerProcess {
  /**
   * @param {object} options
   * @param {number} options.port
   * @param {string} options.logFile   the server's --log-file
   * @param {string} [options.logLevel]
   */
  static async start({ port, logFile, logLevel = 'info' }) {
    const args = [SERVER, '--port', String(port), '--log-file', path.resolve(logFile)];
    args.push('--log-level', logLevel);
    const before = existsSync(logFile) ? readFileSync(logFile, 'utf8').length : 0;
    const server = new ServerProcess(logFile);

    if (WINDOWS) {
      // A process that inherits "ignore Ctrl+C" from its parent ignores the
      // event, so clear that flag before starting the server: it is inherited.
      const argList = args.map((a) => quote(`"${a}"`)).join(',');
      server.pid = Number(
        powershell(
          `${KERNEL32}
[void][ChatTest.Console]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $false)
(Start-Process -FilePath ${quote(process.execPath)} -ArgumentList ${argList} -WindowStyle Hidden -PassThru).Id`,
        ),
      );
    } else {
      server.child = spawn(process.execPath, args, { stdio: 'ignore' });
      server.pid = server.child.pid;
    }

    // Ready once this run's "listening on" line is in the log.
    const end = Date.now() + 10_000;
    while (!server.log().slice(before).includes('listening on')) {
      if (Date.now() > end || !isAlive(server.pid)) {
        server.kill();
        throw new Error(`server on port ${port} did not start (see ${logFile})`);
      }
      await sleep(50);
    }
    server.logStart = before;
    return server;
  }

  constructor(logFile) {
    this.logFile = logFile;
  }

  log() {
    return existsSync(this.logFile) ? readFileSync(this.logFile, 'utf8') : '';
  }

  /** Position in the log, to look only at what was logged after it. */
  mark() {
    return this.log().length;
  }

  logSince(mark) {
    return this.log().slice(mark);
  }

  alive() {
    return isAlive(this.pid);
  }

  /** Ctrl+C, as if pressed in the server's terminal: the server shuts down cleanly. */
  interrupt() {
    if (!WINDOWS) {
      process.kill(this.pid, 'SIGINT');
      return;
    }
    // A helper process leaves its own console, joins the server's, stops
    // itself from reacting to Ctrl+C, and sends Ctrl+C to that console.
    powershell(`${KERNEL32}
[void][ChatTest.Console]::FreeConsole()
if (-not [ChatTest.Console]::AttachConsole(${this.pid})) { throw 'cannot attach to the server console' }
[void][ChatTest.Console]::SetConsoleCtrlHandler([System.IntPtr]::Zero, $true)
if (-not [ChatTest.Console]::GenerateConsoleCtrlEvent(0, 0)) { throw 'cannot send Ctrl+C' }`);
  }

  /** Kill the process outright: kill -9 / Stop-Process -Force. No shutdown code runs. */
  kill() {
    if (!this.alive()) return;
    // On Windows every signal ends the process with TerminateProcess.
    process.kill(this.pid, 'SIGKILL');
  }

  /** Wait until the process has exited; true if it did within `ms`. */
  async waitExit(ms = 5000) {
    const end = Date.now() + ms;
    while (this.alive()) {
      if (Date.now() > end) return false;
      await sleep(50);
    }
    return true;
  }
}

import { spawn } from 'node:child_process';
import type { SendmailConfig } from './config';
import type { SendResult } from './send';

export const SENDMAIL_TIMEOUT_MS = 60_000;

/** "Queued, will be tried again later" (EX_TEMPFAIL): the message may still go out. */
const TEMPORARY_FAILURE = 75;

/** The program needs its own settings and folder, not the passwords in the environment of the app. */
const PASSED_ON = ['PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'TZ', 'TMPDIR'];

/**
 * Hands one message to a program such as Postfix or msmtp. Started without a shell; the addresses come after `--`
 * and cannot start with a dash (isEmailAddress), so neither can be read as an option.
 */
export function sendWithSendmail(config: SendmailConfig, recipient: string, message: Buffer, timeoutMs = SENDMAIL_TIMEOUT_MS): Promise<SendResult> {
  return new Promise((resolve) => {
    const env = Object.fromEntries(PASSED_ON.flatMap((k) => (process.env[k] === undefined ? [] : [[k, process.env[k]]])));
    const child = spawn(config.path, ['-i', '-f', config.from, '--', recipient], { shell: false, stdio: ['pipe', 'ignore', 'ignore'], env: env as NodeJS.ProcessEnv });
    let started = false;
    let done = false;
    const finish = (result: SendResult) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ status: 'unknown', failure: 'interrupted', code: 'ETIMEDOUT' });
    }, timeoutMs);
    child.once('spawn', () => {
      started = true;
      // Unix programs expect LF; the message is plain ASCII, so this changes nothing else.
      child.stdin.end(Buffer.from(message.toString('latin1').replace(/\r\n/g, '\n'), 'latin1'));
    });
    child.once('error', (e: NodeJS.ErrnoException) => finish(started ? { status: 'unknown', failure: 'interrupted', code: e.code ?? 'EUNKNOWN' } : { status: 'failed', failure: 'program', code: e.code ?? 'EUNKNOWN' }));
    // A program that stops early does not read everything; its exit code says what happened.
    child.stdin.on('error', () => undefined);
    child.once('close', (exitCode, signal) => {
      if (exitCode === 0) finish({ status: 'sent' });
      else if (exitCode === null || exitCode === TEMPORARY_FAILURE) finish({ status: 'unknown', failure: 'interrupted', code: signal ?? `exit ${exitCode}` });
      else finish({ status: 'failed', failure: 'program', code: `exit ${exitCode}` });
    });
  });
}

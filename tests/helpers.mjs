// Shared test helpers (not a test file: node --test runs tests/*.test.mjs only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The quoting rule formatCommand (tools/lib/dispatch.mjs) applies to each word of a dry-run `command:` line, written
// out again here so a change to that rule shows up as a failing assertion.
export const q = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : JSON.stringify(a));

// What `agy usage --json` prints (agy 1.6.3), with the given share left in each window of each model group.
export const agyUsage = ({ gemini5h = 0.9, geminiWeekly = 0.8, other5h = 1, otherWeekly = 1 } = {}) => {
  const bucket = (id, window, remaining_fraction) => ({ id, window, ...(remaining_fraction === 0 ? {} : { remaining_fraction }), ...(remaining_fraction === 1 ? {} : { reset_time: '2099-01-02T03:04:00Z' }) });
  return JSON.stringify({ status: 'SUCCESS', response: '', command: { name: 'usage', data: { groups: [
    { buckets: [bucket('gemini-weekly', 'weekly', geminiWeekly), bucket('gemini-5h', '5h', gemini5h)] },
    { buckets: [bucket('3p-weekly', 'weekly', otherWeekly), bucket('3p-5h', '5h', other5h)] },
  ] } } });
};

// The first lines of a stub agy: it answers the quota read (with STUB_USAGE when set) before it records or does anything.
export const STUB_USAGE_BRANCH = `if (process.argv[2] === 'usage') await new Promise(() => process.stdout.write(process.env.STUB_USAGE ?? ${JSON.stringify(agyUsage())}, () => process.exit(0)));
`;

// A RegExp source matching `text` literally.
export const esc = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// Call at the top of a test file that runs orc commands in-process: HOME and USERPROFILE point at a scratch folder for
// the whole file, so a command that defaults --home to the user's home (install, uninstall, sync, status, doctor) can
// never reach the real one. Child processes inherit it. Returns the scratch folder.
export function isolateHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orc-test-home-'));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.on('exit', () => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

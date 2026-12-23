// Reads a project's changes with git and turns them into text with line numbers, ready for review.
import { execFile } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const SAFE_REF = /^[A-Za-z0-9_][\w./\-~^]{0,100}$/;
// Common names of files that hold secrets. Never put in a prompt, even when they are part of the change.
const SECRET = /(^|\/)(\.env[^/]*|\.npmrc|\.netrc|\.pypirc|\.git-credentials|id_(rsa|dsa|ecdsa|ed25519)[^/]*|credentials[^/]*|client_secret[^/]*|service[-_]?account[^/]*\.json|secrets?\.[^/]*)$|(^|\/)\.?secrets?\/|\.(env|pem|key|p12|pfx|keystore|jks|tfvars|tfstate)$/i;
const NOISE = /(^|\/)(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|composer\.lock)$|\.min\.(js|css)$|\.map$/i;
const MAX_NEW_FILE = 200_000;

// A folder's own git settings can name programs for git to run (hooks, fsmonitor, filters, diff
// tools). Reviewing a folder must not run any of them.
function git(dir, args, extra = []) {
  return new Promise((done, fail) => {
    execFile('git', ['-C', dir, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=/dev/null', '-c', 'core.quotepath=false', ...extra, ...args],
      { maxBuffer: 20e6, windowsHide: true, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } },
      (error, stdout, stderr) => {
        if (!error) return done(stdout);
        fail(Object.assign(new Error(error.code === 'ENOENT' ? 'Git is not installed.' : `Git: ${stderr.trim().split('\n')[0] || error.message}`), { status: error.code }));
      });
  });
}

// Filters have names the folder chooses, so each one set inside it is blanked by name.
// Filters from the user's own global settings, such as Git LFS, are left alone.
async function localFilters(dir) {
  const listed = await git(dir, ['config', '--show-scope', '--name-only', '--get-regexp', '^filter\\.'])
    .catch(e => { if (e.status === 1) return ''; throw e; }); // 1 means none are set
  const names = new Set();
  for (const row of listed.split('\n')) {
    const [scope, key = ''] = row.split('\t');
    if (scope === 'local' || scope === 'worktree') names.add(key.slice('filter.'.length, key.lastIndexOf('.')));
  }
  return [...names].flatMap(name => {
    if (name.includes('=')) throw new Error(`This folder has a Git filter that cannot be switched off safely: ${name}`);
    return [`filter.${name}.clean=`, `filter.${name}.process=`, `filter.${name}.required=false`].flatMap(v => ['-c', v]);
  });
}

// Adds the new file's line numbers, so agents can point at a line without counting.
export function numberLines(patch) {
  const out = [];
  let line = 0, inHunk = false;
  for (const row of patch.split('\n')) {
    const hunk = row.match(/^@@ -\S+ \+(\d+)/);
    if (hunk) { line = Number(hunk[1]); inHunk = true; out.push(row); continue; }
    if (!inHunk || row === '' || row.startsWith('\\')) continue;
    if (row.startsWith('-')) out.push(`      - ${row.slice(1)}`);
    else { out.push(`${String(line).padStart(5)} ${row[0] === '+' ? '+' : ' '} ${row.slice(1)}`); line += 1; }
  }
  return out.join('\n');
}

async function newFile(path) {
  const info = await lstat(path);
  // A link could point anywhere on the disk.
  if (!info.isFile()) return { why: 'not a regular file' };
  if (info.size > MAX_NEW_FILE) return { why: 'too large' };
  const text = await readFile(path, 'utf8');
  if (text.includes('\0')) return { why: 'binary' };
  const rows = text.replace(/\n$/, '').split('\n').map(r => `+${r.replace(/\r$/, '')}`);
  return { body: numberLines(`@@ -0,0 +1 @@\n${rows.join('\n')}`) };
}

export async function collectDiff(dir, base = '', limit = 24_000) {
  if (base && !SAFE_REF.test(base)) throw new Error(`That is not a valid branch or commit: ${base}`);
  await git(dir, ['rev-parse', '--git-dir']);
  await git(dir, ['rev-parse', '--verify', '-q', 'HEAD']).catch(() => { throw new Error('This repository has no commits yet. Make a first commit, then review your changes.'); });
  const off = await localFilters(dir);
  const run = args => git(dir, args, off);
  const range = base ? ['--merge-base', base] : ['HEAD'];
  // --relative keeps the review inside the chosen folder, even when it sits in a bigger repository.
  const flags = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--relative', '--submodule=short', '--ignore-submodules=dirty'];
  const changed = (await run([...flags, '--name-only', '-z', ...range, '--'])).split('\0').filter(Boolean);
  const untracked = (await run(['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);

  const parts = [], skipped = [];
  for (const file of [...new Set([...changed, ...untracked])]) {
    if (SECRET.test(file)) { skipped.push({ file, why: 'may hold secrets' }); continue; }
    if (NOISE.test(file)) { skipped.push({ file, why: 'generated' }); continue; }
    let part;
    if (untracked.includes(file)) part = await newFile(join(dir, file));
    else {
      const patch = await run([...flags, '-U5', ...range, '--', `:(literal)${file}`]);
      part = /^Binary files /m.test(patch) ? { why: 'binary' } : { body: numberLines(patch) };
    }
    if (part.why) skipped.push({ file, why: part.why });
    else if (part.body) parts.push({ file, text: `=== ${file}\n${part.body}\n` });
  }

  // Smallest first, so one huge file does not push every other file out.
  parts.sort((a, b) => a.text.length - b.text.length);
  let text = '';
  const files = [];
  for (const part of parts) {
    const room = limit - text.length;
    if (part.text.length <= room) { text += part.text; files.push(part.file); }
    else if (room > 2000) { text += `${part.text.slice(0, room)}\n[cut: too long]\n`; files.push(part.file); skipped.push({ file: part.file, why: 'only partly reviewed, too long' }); }
    else skipped.push({ file: part.file, why: 'left out, diff too long' });
  }
  if (!files.length) throw new Error(skipped.length ? `Nothing to review. Skipped: ${skipped.map(s => `${s.file} (${s.why})`).join(', ')}` : `No changes to review${base ? ` since ${base}` : ''}.`);
  return { text, files, skipped };
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runDebate, parseVote, parseProposal, tally, winner } from '../lib/debate.mjs';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AGENTS, exec } from '../lib/agents.mjs';
import { runReview, parseFindings, parseVerdicts } from '../lib/review.mjs';
import { collectDiff, numberLines } from '../lib/diff.mjs';
import { serve, readConfig } from '../server.mjs';

process.env.HUDDLE_DEMO_DELAY = '1';

const config = over => ({
  question: 'q', needed: 3, rounds: 2, fallback: 'user', saver: true, budget: 0, judge: 'm1',
  members: ['A', 'B', 'C'].map((label, i) => ({ id: `m${i + 1}`, label })),
  ...over,
});

// Runs a debate where `vote(member, round)` decides each ballot.
async function play(cfg, vote, choices = []) {
  const events = [];
  let round = 0;
  await runDebate(cfg, {
    signal: new AbortController().signal,
    emit: e => { events.push(e); if (e.type === 'round') round = e.round; },
    waitForUser: async () => choices.shift() ?? null,
    ask: async (m, prompt) => ({
      text: prompt.includes('single best idea') ? `IDEA: idea ${m.label}\nbecause` : `ok\n${vote(m, round)}`,
      usage: { input: 10, output: 5 },
    }),
  });
  return { events, last: events.at(-1), rounds: events.filter(e => e.type === 'round').length - 1 };
}

test('votes and proposals are read from messy replies', () => {
  const ideas = [{ id: 1 }, { id: 2 }];
  assert.deepEqual(parseVote('End with VOTE: 1\nthinking\n**VOTE:** #2', ideas), { id: 2 });
  assert.deepEqual(parseVote('VOTE: 9', ideas), {});
  assert.deepEqual(parseVote('NEW: merge both', ideas), { newTitle: 'merge both' });
  assert.equal(parseProposal('**IDEA:** Cache it\nfast').title, 'Cache it');
});

test('a tie never wins', () => {
  const board = tally({ a: 1, b: 1, c: 2, d: 2 }, [{ id: 1 }, { id: 2 }]);
  assert.equal(winner(board, 2), null);
});

test('stops as soon as enough agree', async () => {
  const run = await play(config({ needed: 2, rounds: 3 }), m => (m.label === 'C' ? 'VOTE: 3' : 'VOTE: 1'));
  assert.equal(run.last.type, 'done');
  assert.equal(run.last.idea.id, 1);
  assert.equal(run.rounds, 1);
});

test('no agreement hands over to the user, who picks', async () => {
  const run = await play(config(), m => `VOTE: ${m.id.slice(1)}`, [{ pick: 2 }]);
  assert.equal(run.events.filter(e => e.type === 'stuck').length, 1);
  assert.equal(run.rounds, 2);
  assert.equal(run.last.how, 'Decided by you.');
  assert.equal(run.last.idea.id, 2);
});

test('the user can ask for one more round', async () => {
  const run = await play(config({ rounds: 1 }), (m, round) => (round === 1 ? `VOTE: ${m.id.slice(1)}` : 'VOTE: 1'), [{ note: 'think again' }]);
  assert.equal(run.rounds, 2);
  assert.equal(run.last.idea.id, 1);
});

test('"until agreed" gives up when nobody moves', async () => {
  const run = await play(config({ rounds: 0 }), m => `VOTE: ${m.id.slice(1)}`);
  assert.equal(run.rounds, 3);
  assert.ok(run.events.some(e => e.type === 'stuck' && /Nobody has changed/.test(e.why)));
});

test('a judge breaks the deadlock', async () => {
  let calls = 0;
  const run = await play(config({ rounds: 1, fallback: 'judge' }), m => (++calls > 3 ? 'VOTE: 3' : `VOTE: ${m.id.slice(1)}`));
  assert.equal(run.last.type, 'done');
  assert.equal(run.last.idea.id, 3);
});

test('the token budget stops further rounds', async () => {
  const run = await play(config({ rounds: 3, budget: 40 }), () => 'VOTE: 1');
  assert.equal(run.rounds, 0);
  assert.ok(run.events.some(e => e.type === 'stuck' && /budget/.test(e.why)));
});

test('a signed-out member does not block agreement', async () => {
  const run = await play(config(), m => {
    if (m.label === 'C') throw new Error('Not logged in');
    return 'VOTE: 1';
  });
  assert.equal(run.last.type, 'done');
  assert.equal(run.last.how, 'Agreed: 2 of 2 votes in round 1.');
});

test('a failed command is an error even if it printed text', async () => {
  const script = 'console.log("Error: not signed in"); process.exit(1)';
  await assert.rejects(exec(process.execPath, ['-e', script]), /not signed in/);
});

test('config is checked before anything is launched', () => {
  const members = [{ agent: 'demo', count: 2 }];
  assert.equal(readConfig({ question: 'q', members }).members[1].label, 'Demo (free) #2');
  assert.throws(() => readConfig({ question: 'q', members: [{ agent: 'demo', model: 'a" & calc', count: 2 }] }), /not allowed/);
  assert.throws(() => readConfig({ question: 'q', members: [{ agent: 'demo' }] }), /between 2/);
});

test('CLI output is parsed, including errors', () => {
  const codex = '{"type":"item.completed","item":{"type":"agent_message","text":"hi"}}\n{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":1}}';
  assert.deepEqual(AGENTS.codex.parse(codex, 'p'), { text: 'hi', usage: { input: 3, output: 1 } });
  assert.throws(() => AGENTS.claude.parse('{"is_error":true,"result":"Not logged in"}', 'p'), /Not logged in/);
});

test('a whole debate over HTTP, and other websites are refused', async t => {
  const server = await serve(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const body = JSON.stringify({ question: 'What first?', rounds: 3, members: ['optimist', 'skeptic', 'builder'].map(model => ({ agent: 'demo', model })) });
  const headers = { 'content-type': 'application/json' };

  const evil = await fetch(`${base}/api/debate`, { method: 'POST', headers: { ...headers, origin: 'http://evil.example' }, body });
  assert.equal(evil.status, 403);
  assert.equal((await fetch(`${base}/api/debate`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body })).status, 415);
  assert.equal((await fetch(`${base}/../server.mjs`)).status, 404);

  const { id } = await (await fetch(`${base}/api/debate`, { method: 'POST', headers, body })).json();
  const stream = await (await fetch(`${base}/api/debate/${id}/events`)).text();
  assert.match(stream, /"type":"done"/);
  assert.match(stream, /Test the riskiest assumption first/);
});

// A throwaway repository with one committed file, one edit, a new file and a secret.
function sampleRepo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'huddle-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'core.autocrlf=false', ...args]);
  writeFileSync(join(dir, 'sum.js'), 'export const sum = list => {\n  return list.reduce((a, b) => a + b, 0);\n};\n');
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(join(dir, 'sum.js'), 'export const sum = list => {\n  return list.reduce((a, b) => a + b);\n};\n');
  writeFileSync(join(dir, 'new.js'), 'export const one = 1;\n');
  writeFileSync(join(dir, '.env'), 'TOKEN=do-not-send\n');
  return dir;
}

test('the diff has line numbers, includes new files and leaves secrets out', async t => {
  const dir = sampleRepo(t);
  const diff = await collectDiff(dir);
  assert.deepEqual([...diff.files].sort(), ['new.js', 'sum.js']);
  assert.match(diff.text, /^ {4}2 \+ {3}return list\.reduce\(\(a, b\) => a \+ b\);$/m);
  assert.match(diff.text, /^ {6}- {3}return list\.reduce\(\(a, b\) => a \+ b, 0\);$/m);
  assert.doesNotMatch(diff.text, /do-not-send/);
  assert.deepEqual(diff.skipped, [{ file: '.env', why: 'may hold secrets' }]);
  await assert.rejects(collectDiff(dir, '--output=x'), /not a valid/);
});

test('a long diff is cut and says so', async t => {
  const dir = sampleRepo(t);
  writeFileSync(join(dir, 'big.js'), 'const x = 1;\n'.repeat(2000));
  const diff = await collectDiff(dir, '', 3000);
  assert.ok(diff.text.length < 3200);
  assert.ok(diff.skipped.some(s => s.file === 'big.js'));
  assert.equal(numberLines('@@ -1 +7 @@\n+a\n b').split('\n')[2].trim(), '8   b');
});

test('findings and verdicts are read from messy replies', () => {
  const [f] = parseFindings('1. **FINDING:** `src/a.js:12` | HIGH | Crash on empty list\nreduce has no start value');
  assert.deepEqual([f.file, f.line, f.severity, f.title], ['src/a.js', 12, 'high', 'Crash on empty list']);
  assert.match(f.detail, /no start value/);
  assert.deepEqual(parseFindings('NO FINDINGS'), []);
  const v = parseVerdicts('**1:** REAL - yes\n#2) false, no\n3: SAME AS #1\n9: REAL', [1, 2, 3]);
  assert.deepEqual([...v].map(([id, x]) => [id, x.v]), [[1, 'real'], [2, 'false'], [3, 'same']]);
});

async function review(cfg, reply) {
  const events = [];
  await runReview(config({ needed: 3, rounds: 1, question: '', diff: { text: '=== a.js\n    1 + x', files: ['a.js'], skipped: [] }, ...cfg }), {
    signal: new AbortController().signal,
    emit: e => events.push(e),
    ask: async (m, prompt) => ({ text: reply(m.label, !prompt.includes('The reviewers reported'), prompt), usage: { input: 10, output: 5 } }),
  });
  return events.at(-1);
}

const found = { A: 'FINDING: a.js:1 | high | Crash on empty list', B: 'FINDING: a.js:1 | high | Empty list crash', C: 'FINDING: a.js:9 | low | Odd name' };

test('findings are pooled, voted on and reported', async () => {
  const last = await review({}, (who, finding) => (finding ? found[who] : '1: REAL\n2: FALSE - fine'));
  assert.equal(last.type, 'report');
  // A and B described the same line, so it is one finding.
  assert.deepEqual(last.items.map(i => [i.title, i.status, i.by.length]), [['Crash on empty list', 'confirmed', 2], ['Odd name', 'rejected', 1]]);
  assert.match(last.markdown, /## Confirmed \(1\)/);
});

test('a split vote is left to the user, or to the judge', async () => {
  const reply = (who, finding) => (finding ? (who === 'A' ? found.A : 'NO FINDINGS') : `1: ${who === 'C' ? 'FALSE' : 'REAL'}`);
  assert.equal((await review({}, reply)).items[0].status, 'disputed');
  const judged = await review({ fallback: 'judge', judge: 'm3' }, reply);
  assert.equal(judged.items[0].status, 'rejected');
});

test('members agreeing that two findings are one merges them', async () => {
  const last = await review({}, (who, finding) => (finding ? { A: found.A, B: 'FINDING: a.js:5 | high | reduce throws', C: 'NO FINDINGS' }[who] : '1: REAL\n2: SAME 1'));
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].by.length, 2);
});

test('one of two members is enough to merge, and nothing is lost', async () => {
  const members = ['A', 'B'].map((label, i) => ({ id: `m${i + 1}`, label }));
  const last = await review({ members, needed: 2 }, (who, finding) => (finding
    ? { A: 'FINDING: a.js:1 | low | Saves are not awaited', B: 'FINDING: a.js:1 | high | Function returns too early' }[who]
    : who === 'A' ? '1: REAL\n2: SAME 1' : '1: REAL\n2: REAL'));
  assert.equal(last.items.length, 1);
  assert.equal(last.items[0].severity, 'high');
  assert.match(last.items[0].detail, /Also reported at a\.js:1: Function returns too early/);
});

test('a review over HTTP, and a clear error when there is nothing to review', async t => {
  const dir = sampleRepo(t);
  const server = await serve(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = body => fetch(`${base}/api/debate`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const members = ['optimist', 'skeptic', 'builder'].map(model => ({ agent: 'demo', model }));

  const { id } = await (await send({ mode: 'review', repo: dir, members, rounds: 1 })).json();
  const stream = await (await fetch(`${base}/api/debate/${id}/events`)).text();
  assert.match(stream, /"type":"report"/);
  assert.match(stream, /"status":"confirmed"/);

  const none = await send({ mode: 'review', repo: dir, base: 'no-such-branch', members });
  assert.equal(none.status, 400);
  assert.equal((await send({ mode: 'review', members })).status, 400);
});

test('reading a diff runs nothing that the folder itself configured', async t => {
  const dir = sampleRepo(t);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args]);
  writeFileSync(join(dir, '.git', 'hooks', 'post-index-change'), '#!/bin/sh\ntouch ran-hook\n', { mode: 0o755 });
  writeFileSync(join(dir, '.gitattributes'), '*.js filter=evil\n');
  git('config', 'filter.evil.clean', 'touch ran-filter; cat');
  git('config', 'filter.evil.required', 'true');
  const diff = await collectDiff(dir);
  assert.ok(diff.files.includes('sum.js'));
  assert.equal(existsSync(join(dir, 'ran-filter')), false);
  assert.equal(existsSync(join(dir, 'ran-hook')), false);
});

test('only the chosen folder is read, and secret files are skipped', async t => {
  const dir = sampleRepo(t);
  mkdirSync(join(dir, 'sub', 'secrets'), { recursive: true });
  for (const file of ['prod.env', '.git-credentials', 'client_secret.json', 'terraform.tfvars', 'secrets/db.yaml', 'ok.js']) {
    writeFileSync(join(dir, 'sub', file), 'value\n');
  }
  const diff = await collectDiff(join(dir, 'sub'));
  assert.deepEqual(diff.files, ['ok.js']);
  assert.equal(diff.skipped.length, 5);
});

test('a reply in the wrong format is not counted as a clean review', async () => {
  const last = await review({ rounds: 1 }, () => '### 1. Something is broken on line 1');
  assert.equal(last.complete, false);
  assert.match(last.note, /No review from A, B, C/);
  assert.doesNotMatch(last.markdown, /No problems were reported/);
  assert.equal(parseFindings('FINDING #2: a.js:3 | low | x').length, 1);
});

test('different problems stay separate', async () => {
  const members = ['A', 'B'].map((label, i) => ({ id: `m${i + 1}`, label }));
  const last = await review({ members, needed: 2 }, (who, finding) => (finding
    ? { A: 'FINDING: a.js:1 | low | SQL injection in user query', B: 'FINDING: a.js:1 | high | Null dereference in user query\nFINDING: b.js:90 | high | Table is dropped' }[who]
    : who === 'A' ? '1: REAL\n2: REAL\n3: SAME 1' : '1: REAL\n2: REAL\n3: REAL'));
  assert.equal(last.items.length, 3);
});

test('a judge calling a finding a duplicate merges it', async () => {
  const last = await review({ fallback: 'judge', judge: 'm3' }, (who, finding, prompt) => {
    if (finding) return who === 'A' ? 'FINDING: a.js:1 | low | first thing\nFINDING: a.js:40 | low | other words' : 'NO FINDINGS';
    return prompt.includes('You disagreed') ? '1: REAL\n2: SAME 1' : `1: ${who === 'C' ? 'FALSE' : 'REAL'}\n2: ${who === 'C' ? 'FALSE' : 'REAL'}`;
  });
  assert.equal(last.items.length, 1);
  assert.doesNotMatch(last.note, /Still disputed/);
});

test('a leftover compare field does not block a debate', () => {
  const members = [{ agent: 'demo' }, { agent: 'demo' }];
  assert.equal(readConfig({ question: 'q', members, base: 'HEAD@{1}' }).base, '');
});

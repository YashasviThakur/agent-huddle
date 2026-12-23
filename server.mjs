#!/usr/bin/env node
// Local web server: serves the chat page and runs debates. Only this computer can reach it.
import { createServer } from 'node:http';
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { AGENTS, SAFE_MODEL, SAFE_EFFORT, detect, findBin, exec } from './lib/agents.mjs';
import { runDebate } from './lib/debate.mjs';
import { runReview } from './lib/review.mjs';
import { collectDiff, SAFE_REF } from './lib/diff.mjs';
import { demoAsk } from './lib/demo.mjs';

const PUBLIC = fileURLToPath(new URL('./public/', import.meta.url));
const TYPES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'] };
const TIMEOUT = Number(process.env.HUDDLE_TIMEOUT_MS) || 10 * 60_000;
const MAX_MEMBERS = 8;

const sessions = new Map();

export function readConfig(body) {
  const mode = body.mode === 'review' ? 'review' : 'debate';
  const question = String(body.question ?? '').trim().slice(0, 8000);
  // A review can start with no text: the change itself is the question.
  if (!question && mode === 'debate') throw new Error('Type a question first.');
  const members = [];
  for (const row of Array.isArray(body.members) ? body.members : []) {
    const agent = String(row.agent);
    const model = String(row.model ?? '').trim();
    const effort = String(row.effort ?? '');
    if (!Object.hasOwn(AGENTS, agent)) throw new Error(`Unknown agent: ${agent}`);
    if (model && !SAFE_MODEL.test(model)) throw new Error(`Model name has characters that are not allowed: ${model}`);
    if (!SAFE_EFFORT.test(effort)) throw new Error(`Bad effort value: ${effort}`);
    const count = Math.min(Math.max(Math.trunc(Number(row.count)) || 1, 1), MAX_MEMBERS);
    for (let i = 0; i < count; i++) members.push({ agent, model, effort });
  }
  if (members.length < 2 || members.length > MAX_MEMBERS) throw new Error(`Pick between 2 and ${MAX_MEMBERS} members.`);
  const seen = {};
  members.forEach((m, i) => {
    const base = `${AGENTS[m.agent].name}${m.model ? ` · ${m.model}` : ''}`;
    seen[base] = (seen[base] ?? 0) + 1;
    m.id = `m${i + 1}`;
    m.label = members.filter(o => o.agent === m.agent && o.model === m.model).length > 1 ? `${base} #${seen[base]}` : base;
    m.color = AGENTS[m.agent].color;
  });
  const needed = Math.min(Math.max(Math.trunc(Number(body.needed)) || members.length, 1), members.length);
  const repo = String(body.repo ?? '').trim();
  if (repo && !(existsSync(repo) && statSync(repo).isDirectory())) throw new Error(`Folder not found: ${repo}`);
  if (mode === 'review' && !repo) throw new Error('Choose the project folder to review.');
  // Only a review uses it, so a leftover value in the hidden field never blocks a debate.
  const base = mode === 'review' ? String(body.base ?? '').trim() : '';
  if (base && !SAFE_REF.test(base)) throw new Error(`That is not a valid branch or commit: ${base}`);
  return {
    mode, base, question, members, needed,
    explore: mode === 'review' && body.explore === true,
    rounds: Math.min(Math.max(Math.trunc(Number(body.rounds)) || 0, 0), 20), // 0 = until agreed
    fallback: body.fallback === 'judge' ? 'judge' : 'user',
    judge: members.find(m => m.id === body.judge)?.id ?? members[0].id,
    saver: body.saver !== false,
    budget: Math.max(Math.trunc(Number(body.budget)) || 0, 0),
    repo: repo ? resolve(repo) : '',
  };
}

function makeAsk(config, workdir) {
  // A review already has the diff in the prompt, so the folder is opened only if asked.
  const folder = config.mode === 'review' && !config.explore ? '' : config.repo;
  return async (member, prompt, signal) => {
    if (member.agent === 'demo') return demoAsk(member, prompt, signal);
    const agent = AGENTS[member.agent];
    const bin = findBin(member.agent);
    if (!bin) throw new Error(`${agent.name} is not installed. Install: ${agent.install}`);
    // Its adapter cuts the middle of very long prompts, which in a review is the diff itself.
    if (config.mode === 'review' && member.agent === 'antigravity' && prompt.length > 28_000) {
      throw new Error('Too long for Antigravity without cutting the diff. Use fewer members or a smaller change.');
    }
    const promptFile = join(workdir, `${member.id}.md`);
    if (agent.promptAsFile) await writeFile(promptFile, prompt);
    const args = agent.args({ model: member.model, effort: member.effort, lean: config.saver, repo: folder, prompt, promptFile });
    const input = agent.promptAsArg || agent.promptAsFile ? '' : prompt;
    const out = await exec(bin, args, { cwd: folder || workdir, input, signal, timeout: TIMEOUT });
    return agent.parse(out, prompt);
  };
}

async function start(config) {
  if (config.mode === 'review') {
    // Read before the chat opens, so "nothing to review" is a plain error and costs nothing.
    // agy takes its prompt on the command line, which limits how much diff it can carry.
    const limit = config.members.some(m => m.agent === 'antigravity') ? 14_000 : config.saver ? 24_000 : 80_000;
    config.diff = await collectDiff(config.repo, config.base, limit);
  }
  const id = randomUUID();
  const session = { events: [], clients: new Set(), abort: new AbortController(), waiting: null, over: false, notes: [], idle: null };
  sessions.set(id, session);
  const emit = event => {
    session.events.push(event);
    for (const res of session.clients) res.write(frame(session.events.length, event));
  };
  session.emit = emit;
  const waitForUser = () => new Promise(done => {
    session.waiting = choice => { session.waiting = null; done(choice); };
  });
  // Agents run in an empty folder unless the user chose one to read.
  const workdir = await mkdtemp(join(tmpdir(), 'huddle-'));
  emit({ type: 'start', members: config.members, question: config.question });
  const run = config.mode === 'review' ? runReview : runDebate;
  run(config, { ask: makeAsk(config, workdir), emit, signal: session.abort.signal, waitForUser, notes: session.notes })
    .catch(e => emit({ type: 'stopped', reason: `Something broke: ${e.message}` }))
    .finally(() => {
      session.over = true;
      for (const res of session.clients) res.end();
      rm(workdir, { recursive: true, force: true }).catch(() => {});
    });
  return id;
}

// The id lets a reconnecting browser say how far it got, so nothing is shown twice.
const frame = (n, event) => `id: ${n}\ndata: ${JSON.stringify(event)}\n\n`;

function stop(session) {
  session.abort.abort();
  session.waiting?.(null);
}

function send(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise((done, fail) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', d => {
      body += d;
      if (body.length > 100_000) { fail(new Error('Request too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { done(JSON.parse(body || '{}') ?? {}); } catch { fail(new Error('Bad JSON')); }
    });
    req.on('error', fail);
  });
}

async function handle(req, res) {
  // These endpoints start programs on this machine, so refuse anything that is not our own page:
  // the Host check blocks DNS rebinding, the Origin and content type checks block other websites.
  const host = req.headers.host ?? '';
  if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/.test(host)) return send(res, 403, { error: 'Forbidden host' });
  if (req.method === 'POST') {
    const origin = req.headers.origin;
    if (origin && origin !== `http://${host}`) return send(res, 403, { error: 'Forbidden origin' });
    if (!req.headers['content-type']?.startsWith('application/json')) return send(res, 415, { error: 'JSON only' });
  }

  const url = new URL(req.url, `http://${host}`);
  const file = req.method === 'GET' && Object.hasOwn(TYPES, url.pathname) && TYPES[url.pathname];
  if (file) {
    res.writeHead(200, {
      'content-type': `${file[1]}; charset=utf-8`,
      'content-security-policy': "default-src 'self'; img-src 'self' data:",
    });
    return res.end(await readFile(join(PUBLIC, file[0])));
  }
  if (req.method === 'GET' && url.pathname === '/api/agents') return send(res, 200, await detect());

  const [, api, debate, id, action] = url.pathname.split('/');
  if (api !== 'api' || debate !== 'debate') return send(res, 404, { error: 'Not found' });
  if (req.method === 'POST' && !id) return send(res, 200, { id: await start(readConfig(await readBody(req))) });

  const session = sessions.get(id);
  if (!session) return send(res, 404, { error: 'That chat is gone. Start a new one.' });
  if (req.method === 'GET' && action === 'events') {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const seen = Number(req.headers['last-event-id']) || 0;
    session.events.slice(seen).forEach((e, i) => res.write(frame(seen + i + 1, e)));
    if (session.over) return res.end();
    session.clients.add(res);
    clearTimeout(session.idle);
    // Nobody watching means nobody wants to pay for it: stop a minute after the last tab closes.
    req.on('close', () => {
      session.clients.delete(res);
      if (!session.clients.size && !session.over) session.idle = setTimeout(() => stop(session), 60_000).unref();
    });
    return;
  }
  if (req.method === 'POST' && action === 'stop') {
    stop(session);
    return send(res, 200, {});
  }
  if (req.method === 'POST' && action === 'say') {
    const note = String((await readBody(req)).note ?? '').trim().slice(0, 1000);
    if (!note || session.over) return send(res, 409, { error: 'This chat has ended.' });
    session.notes.push(note);
    session.emit({ type: 'you', text: note });
    return send(res, 200, {});
  }
  if (req.method === 'POST' && action === 'decide') {
    const body = await readBody(req);
    if (!session.waiting) return send(res, 409, { error: 'The agents are not waiting for you right now.' });
    session.waiting({ pick: Number(body.pick) || 0, note: String(body.note ?? '').trim() });
    return send(res, 200, {});
  }
  return send(res, 404, { error: 'Not found' });
}

export function serve(port) {
  const server = createServer((req, res) => {
    handle(req, res).catch(e => (res.headersSent ? res.end() : send(res, 400, { error: e.message })));
  });
  return new Promise((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', () => done(server));
  });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 4600;
  serve(port).then(
    () => console.log(`Agent Huddle is running: http://localhost:${port}`),
    e => {
      console.error(e.code === 'EADDRINUSE' ? `Port ${port} is busy. Try: PORT=4601 npm start` : e.message);
      process.exit(1);
    },
  );
  process.on('SIGINT', () => {
    for (const s of sessions.values()) s.abort.abort();
    setTimeout(() => process.exit(0), 300);
  });
}

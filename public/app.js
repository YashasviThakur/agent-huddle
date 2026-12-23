// The whole front end. Agent text is only ever inserted as text, never as HTML.
const $ = id => document.getElementById(id);

function el(tag, props = {}, ...kids) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (k === 'color') node.style.setProperty('--c', v);
    else if (k in node) node[k] = v;
    else node.setAttribute(k, v);
  }
  node.append(...kids.filter(k => k !== null && k !== false && k !== undefined));
  return node;
}

const SAVED = 'huddle-setup';
const setup = Object.assign(
  { rows: [], rounds: 2, drop: 0, fallback: 'user', judge: 0, saver: true, budget: 0, repo: '' },
  JSON.parse(localStorage.getItem(SAVED) || '{}'),
);
const save = () => localStorage.setItem(SAVED, JSON.stringify(setup));

let agents = [];
let chat = null; // { id, source, members, state: 'running' | 'stuck' | 'over', typing: Set, tokens, estimated }

async function api(path, body) {
  const res = await fetch(path, body && { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

// ---------- left side ----------

const agentOf = id => agents.find(a => a.id === id);
const initials = name => name.replace(/[^A-Za-z ]/g, '').split(' ').map(w => w[0]).join('').slice(0, 2).toUpperCase();

function renderAgents() {
  $('agents').replaceChildren(...agents.map(a => {
    const connected = setup.rows.some(r => r.agent === a.id);
    const detail = !a.installed
      ? el('small', {}, 'Not installed: ', el('code', { textContent: a.install }))
      : el('small', {}, a.id === 'demo' ? 'Scripted replies, zero tokens' : a.note ? `Installed, not signed in? Try: ${a.login}` : `Found. Sign in once with: ${a.login}`);
    return el('li', { className: 'agent', title: a.note },
      el('span', { className: 'avatar', color: a.color, textContent: initials(a.name), 'aria-hidden': 'true' }),
      el('span', { className: 'who' }, el('b', { textContent: a.name }), detail),
      a.installed && el('button', {
        className: connected ? 'pill on' : 'pill',
        textContent: connected ? '✓ Connected' : 'Connect',
        'aria-pressed': String(connected),
        onclick: () => {
          if (connected) setup.rows = setup.rows.filter(r => r.agent !== a.id);
          else setup.rows.push(newRow(a));
          render();
        },
      }));
  }));
}

const newRow = a => ({
  agent: a.id,
  // Demo members with the same persona would only echo each other.
  model: a.id === 'demo' ? a.models.find(m => !setup.rows.some(r => r.agent === 'demo' && r.model === m)) ?? a.models[0] : '',
  effort: a.efforts.includes('low') ? 'low' : '',
  count: 1,
});
const connectedRows = () => setup.rows.filter(r => agentOf(r.agent)?.installed);
const total = () => connectedRows().reduce((n, r) => n + r.count, 0);

function renderRoster() {
  const rows = connectedRows();
  $('roster').replaceChildren(...rows.map(row => {
    const a = agentOf(row.agent);
    const custom = row.custom || (row.model && !a.models.includes(row.model));
    const step = d => { row.count = Math.min(Math.max(row.count + d, 1), 8); render(); };
    return el('div', { className: 'row', color: a.color },
      el('div', { className: 'row-head' },
        el('b', { textContent: a.name }),
        el('button', { className: 'icon', textContent: '✕', 'aria-label': `Remove ${a.name} row`, onclick: () => { setup.rows.splice(setup.rows.indexOf(row), 1); render(); } })),
      el('div', { className: 'row-grid' },
        el('select', {
          'aria-label': `${a.name} model`,
          onchange: e => {
            row.custom = e.target.value === '*';
            row.model = row.custom ? '' : e.target.value;
            render();
          },
        },
          el('option', { value: '', textContent: 'Default model', selected: !custom && !row.model }),
          ...a.models.map(m => el('option', { value: m, textContent: m, selected: !custom && row.model === m })),
          el('option', { value: '*', textContent: 'Other (type it)…', selected: custom })),
        el('span', { className: 'stepper' },
          el('button', { textContent: '−', 'aria-label': 'One fewer', onclick: () => step(-1) }),
          el('b', { textContent: `×${row.count}` }),
          el('button', { textContent: '+', 'aria-label': 'One more', onclick: () => step(1) })),
        custom && el('input', { type: 'text', className: 'wide', value: row.model, placeholder: 'Exact model name', 'aria-label': 'Model name', oninput: e => { row.model = e.target.value.trim(); save(); } }),
        a.efforts.length > 0 && el('select', { className: 'wide', 'aria-label': `${a.name} effort`, onchange: e => { row.effort = e.target.value; save(); } },
          el('option', { value: '', textContent: 'Default effort' }),
          ...a.efforts.map(v => el('option', { value: v, textContent: `Effort: ${v}`, selected: row.effort === v })))),
      el('button', { className: 'link', textContent: `+ another ${a.name} model`, onclick: () => { setup.rows.splice(setup.rows.indexOf(row) + 1, 0, newRow(a)); render(); } }));
  }));
  if (!rows.length) $('roster').append(el('p', { className: 'muted', textContent: 'Connect an agent above.' }));
}

// Same order and limits the server uses, so the judge list matches member ids.
function memberNames() {
  return connectedRows().flatMap(r => Array(r.count).fill(`${agentOf(r.agent).name}${r.model ? ` · ${r.model}` : ''}`));
}

function renderRules() {
  const n = total();
  $('count').textContent = n;
  const majority = Math.floor(n / 2) + 1;
  const options = [];
  for (let drop = 0; n - drop >= majority && n > 1; drop++) {
    const votes = n - drop;
    const label = drop === 0 ? `Everyone (${votes} of ${n})` : `N−${drop} (${votes} of ${n})`;
    options.push(el('option', { value: drop, textContent: label }));
  }
  $('needed').replaceChildren(...(options.length ? options : [el('option', { value: 0, textContent: 'Everyone' })]));
  $('needed').value = String(Math.min(setup.drop, Math.max(options.length - 1, 0)));
  $('judge').replaceChildren(...memberNames().map((name, i) => el('option', { value: i, textContent: `${i + 1}. ${name}` })));
  $('judge').value = String(setup.judge < n ? setup.judge : 0);
  $('judge-field').hidden = setup.fallback !== 'judge';
  if (!chat) $('status').textContent = n < 2 ? 'Connect at least two members to begin' : n > 8 ? 'Too many members (8 at most)' : `${n} members ready`;
}

function render() {
  save();
  renderAgents();
  renderRoster();
  renderRules();
}

async function scan() {
  $('rescan').disabled = true;
  try {
    agents = await api('/api/agents');
    render();
  } catch (e) {
    $('agents').replaceChildren(el('li', { textContent: `Could not scan: ${e.message}` }));
  }
  $('rescan').disabled = false;
}

// ---------- chat ----------

const box = $('chat');
const saveMd = el('button', {
  id: 'save',
  className: 'pill',
  hidden: true,
  textContent: 'Save .md',
  title: 'Download chat as a Markdown file',
  onclick: downloadMarkdown,
});
$('new').before(saveMd);
const member = id => chat.members.find(m => m.id === id);
const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const fmt = n => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));

function add(node) {
  // Follow the chat only if the reader is already at the bottom.
  const stick = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.append(node);
  if (stick) box.scrollTop = box.scrollHeight;
  return node;
}

function bubble(m, ...content) {
  return el('div', { className: 'msg', color: m.color },
    el('span', { className: 'avatar', textContent: initials(m.label), 'aria-hidden': 'true' }),
    el('div', { className: 'bubble' }, el('span', { className: 'name', textContent: m.label }), ...content));
}

const mine = text => add(el('div', { className: 'msg mine' },
  el('div', { className: 'bubble' }, el('div', { className: 'text', textContent: text }), el('span', { className: 'meta', textContent: `${clock()} ✓✓` }))));

function doneTyping(id) {
  chat.typing.delete(id);
  $(`typing-${id}`)?.remove();
}

function setState(state) {
  chat.state = state;
  $('stop').hidden = state === 'over';
  saveMd.hidden = state !== 'over';
  $('new').hidden = state !== 'over';
  $('input').placeholder = { running: 'Add a comment for the next round…', stuck: 'Say something to run one more round…', over: 'Ask a new question…' }[state];
}

function status() {
  if (chat.typing.size) {
    const names = [...chat.typing].map(id => member(id).label);
    $('status').textContent = `${names.join(', ')} ${names.length > 1 ? 'are' : 'is'} typing…`;
  } else {
    $('status').textContent = chat.state === 'stuck' ? 'Waiting for your decision' : chat.members.map(m => m.label).join(', ');
  }
}

function tallyList(board, needed, onPick) {
  const max = chat.members.length;
  return el('div', {}, ...board.filter(i => i.voters.length || onPick).map(i =>
    el('div', { className: 'tally' },
      el('span', {}, el('b', { textContent: `#${i.id} ` }), i.title),
      onPick
        ? el('button', { className: 'pill', textContent: `Pick (${i.voters.length} vote${i.voters.length === 1 ? '' : 's'})`, onclick: () => onPick(i.id) })
        : el('span', { className: 'badge', textContent: `${i.voters.length}/${needed}` }),
      el('meter', { min: 0, max, value: i.voters.length, 'aria-label': `${i.voters.length} of ${max} votes` }))));
}

function decide(body) {
  api(`/api/debate/${chat.id}/decide`, body).then(() => {
    document.querySelectorAll('.stuck button').forEach(b => { b.disabled = true; });
    setState('running');
    status();
  }).catch(e => add(el('p', { className: 'note', textContent: e.message })));
}

const HANDLERS = {
  start: () => {},
  you: e => mine(e.text),
  round: e => add(el('p', { className: 'note', textContent: e.round ? `Round ${e.round}: discuss and vote` : 'Everyone proposes an idea' })),
  typing: e => {
    chat.typing.add(e.member);
    const node = bubble(member(e.member), el('div', { className: 'dots', 'aria-label': 'typing' }, el('span'), el('span'), el('span')));
    node.id = `typing-${e.member}`;
    add(node);
  },
  message: e => {
    doneTyping(e.member);
    const approx = e.usage.estimated ? '~' : '';
    chat.estimated ||= !!e.usage.estimated;
    chat.tokens = e.tokens;
    $('tokens').textContent = `${chat.estimated ? '~' : ''}${fmt(e.tokens)} tokens`;
    const isIdea = e.idea !== undefined;
    const text = isIdea ? e.body : e.text.replace(/^[*\s>]*(VOTE|NEW(\s+IDEA)?)\b[*\s]*:.*$/gim, '').trim();
    add(bubble(member(e.member),
      isIdea && el('div', {}, el('b', { textContent: `💡 #${e.idea} ${e.ideaTitle}` })),
      el('div', { className: 'text', textContent: text }),
      e.vote ? el('span', { className: 'chip', textContent: `${e.judge ? '⚖️ picks' : '🗳 votes'} #${e.vote} ${e.voteTitle ?? ''}` }) : null,
      el('span', { className: 'meta', textContent: `${approx}${fmt(e.usage.input)} in · ${approx}${fmt(e.usage.output)} out · ${clock()}` })));
  },
  error: e => {
    doneTyping(e.member);
    const node = bubble(member(e.member), el('div', { className: 'text', textContent: `⚠️ ${e.text}` }));
    node.classList.add('error');
    add(node);
  },
  system: e => add(el('p', { className: 'note', textContent: e.text })),
  board: e => {
    if (e.board.some(i => i.voters.length)) add(el('div', { className: 'card' }, el('h3', { textContent: 'Vote count' }), tallyList(e.board, e.needed)));
  },
  stuck: e => {
    setState('stuck');
    add(el('div', { className: 'card stuck' },
      el('h3', { textContent: 'They could not agree. You decide.' }),
      el('p', { className: 'muted', textContent: e.why }),
      tallyList(e.board, 0, pick => decide({ pick })),
      el('button', { className: 'pill on', textContent: 'One more round', onclick: () => decide({}) })));
  },
  done: e => {
    add(el('div', { className: 'card win' },
      el('h3', { textContent: `✅ ${e.idea.title}` }),
      el('p', { className: 'text', textContent: e.idea.body || '' }),
      el('p', { className: 'muted', textContent: `${e.how} Proposed by ${e.idea.by}.` })));
    end();
  },
  stopped: e => {
    add(el('p', { className: 'note', textContent: e.reason || 'Chat stopped.' }));
    end();
  },
};

const oneLine = s => String(s ?? '').replace(/[\r\n]+/g, ' ').trim();
const mdCell = s => oneLine(s).replace(/([|\\`<>])/g, '\\$1');
const quoteBlock = s => {
  const clean = String(s ?? '').replace(/\r\n?/g, '\n').trim();
  return clean ? clean.split('\n').map(line => (line ? `> ${line}` : '>')).join('\n') : '';
};

function downloadName(question) {
  const slug = String(question ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48);
  return `huddle-${slug || 'chat'}.md`;
}

function formatMarkdown(session) {
  const byId = Object.fromEntries((session.members || []).map(m => [m.id, m.label]));
  const labelOf = id => byId[id] ?? id;
  const out = [`# ${oneLine(session.question || 'Agent Huddle')}`];
  if (session.members?.length) out.push('', `- **Members:** ${session.members.map(m => oneLine(m.label)).join(', ')}`, `- **Tokens:** ${session.estimated ? '~' : ''}${fmt(session.tokens || 0)}`);

  let board = null;
  let needed = session.members?.length || 0;
  let winner = null;
  let stopped = null;

  out.push('', '## Messages');
  for (const e of session.events || []) {
    if (e.type === 'round') {
      out.push('', `### ${e.round ? `Round ${e.round}: discuss and vote` : 'Everyone proposes an idea'}`);
    } else if (e.type === 'you') {
      out.push('', '**You**', '', quoteBlock(e.text));
    } else if (e.type === 'message') {
      const isIdea = e.idea !== undefined;
      const body = isIdea ? e.body : String(e.text ?? '').replace(/^[*\s>]*(VOTE|NEW(\s+IDEA)?)\b[*\s]*:.*$/gim, '').trim();
      const parts = [`**${oneLine(labelOf(e.member))}**`];
      if (isIdea) parts.push(`💡 #${e.idea} ${oneLine(e.ideaTitle)}`);
      if (e.vote) parts.push(`${e.judge ? '⚖️ picks' : '🗳 votes'} #${e.vote}${e.voteTitle ? ` ${oneLine(e.voteTitle)}` : ''}`);
      out.push('', parts.join(' — '));
      const quoted = quoteBlock(body);
      if (quoted) out.push('', quoted);
    } else if (e.type === 'error') {
      out.push('', `**${oneLine(labelOf(e.member))}** — ⚠️ Error`);
      const quoted = quoteBlock(e.text);
      if (quoted) out.push('', quoted);
    } else if (e.type === 'system') {
      out.push('', `*${oneLine(e.text)}*`);
    } else if (e.type === 'board') {
      board = e.board;
      needed = e.needed;
    } else if (e.type === 'stuck') {
      if (e.board) board = e.board;
      out.push('', `*Handed over to user: ${oneLine(e.why)}*`);
    } else if (e.type === 'done') {
      winner = e;
    } else if (e.type === 'stopped') {
      stopped = e;
    }
  }

  out.push('', '## Vote count');
  if (board?.length) {
    out.push('', '| Idea | Votes | Voters |', '| --- | --- | --- |');
    for (const i of board) {
      const voters = i.voters?.length ? i.voters.map(id => mdCell(labelOf(id))).join(', ') : '—';
      out.push(`| #${i.id} ${mdCell(i.title)} | ${i.voters?.length || 0}/${needed} | ${voters} |`);
    }
  } else {
    out.push('', '*No votes recorded.*');
  }

  if (winner?.idea) {
    out.push('', '## Winner', '', `### ✅ #${winner.idea.id} ${oneLine(winner.idea.title)}`);
    const body = quoteBlock(winner.idea.body);
    if (body) out.push('', body);
    out.push('', `${oneLine(winner.how)} Proposed by ${oneLine(winner.idea.by)}.`);
  } else if (stopped) {
    out.push('', '## Result', '', oneLine(stopped.reason || 'Chat stopped.'));
  }

  return `${out.join('\n')}\n`;
}

function downloadMarkdown() {
  if (!chat) return;
  const blob = new Blob([formatMarkdown(chat)], { type: 'text/markdown;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = el('a', { href: url, download: downloadName(chat.question) });
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function end() {
  chat.source.close();
  chat.typing.forEach(doneTyping);
  document.querySelectorAll('.stuck button').forEach(b => { b.disabled = true; });
  setState('over');
}

async function start(question) {
  const rows = connectedRows();
  const n = total();
  const needed = n - Number($('needed').value);
  const { id } = await api('/api/debate', {
    question,
    members: rows.map(({ agent, model, effort, count }) => ({ agent, model, effort, count })),
    rounds: setup.rounds, needed, fallback: setup.fallback, judge: `m${Number($('judge').value) + 1}`,
    saver: setup.saver, budget: setup.budget, repo: setup.repo,
  });
  box.replaceChildren();
  mine(question);
  const source = new EventSource(`/api/debate/${id}/events`);
  chat = { id, source, question, members: [], typing: new Set(), tokens: 0, estimated: false, events: [] };
  $('chat-name').textContent = question;
  $('tokens').hidden = false;
  $('tokens').textContent = '0 tokens';
  setState('running');
  source.onmessage = msg => {
    const e = JSON.parse(msg.data);
    chat.events.push(e);
    if (e.type === 'start') {
      chat.members = e.members;
      if (e.question) chat.question = e.question;
    }
    HANDLERS[e.type](e);
    if (chat.state !== 'over') status();
    else $('status').textContent = 'Chat finished';
  };
  source.onerror = () => {
    if (source.readyState === EventSource.CLOSED && chat.state !== 'over') {
      add(el('p', { className: 'note', textContent: 'Lost the connection to the server.' }));
      end();
    }
  };
}

// ---------- wiring ----------

let sending = false;
$('composer').addEventListener('submit', async e => {
  e.preventDefault();
  const text = $('input').value.trim();
  // A second Enter while the first is on its way would start a second paid debate.
  if (!text || sending) return;
  sending = true;
  document.querySelector('.send').disabled = true;
  try {
    if (chat?.state === 'running') await api(`/api/debate/${chat.id}/say`, { note: text });
    else if (chat?.state === 'stuck') decide({ note: text });
    else await start(text);
    $('input').value = '';
  } catch (err) {
    $('empty')?.remove();
    add(el('p', { className: 'note', textContent: err.message }));
  } finally {
    sending = false;
    document.querySelector('.send').disabled = false;
  }
});
$('input').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    $('composer').requestSubmit();
  }
});
$('stop').addEventListener('click', () => api(`/api/debate/${chat.id}/stop`, {}).catch(() => end()));
$('new').addEventListener('click', () => location.reload());
$('rescan').addEventListener('click', scan);
$('open-side').addEventListener('click', () => $('side').classList.add('open'));
$('close-side').addEventListener('click', () => $('side').classList.remove('open'));

document.querySelector(`input[name=rounds][value="${setup.rounds}"]`)?.click();
$('rounds').addEventListener('change', e => { setup.rounds = Number(e.target.value); save(); });
$('needed').addEventListener('change', e => { setup.drop = Number(e.target.value); save(); });
$('judge').addEventListener('change', e => { setup.judge = Number(e.target.value); save(); });
$('fallback').value = setup.fallback;
$('fallback').addEventListener('change', e => { setup.fallback = e.target.value; render(); });
$('saver').checked = setup.saver;
$('saver').addEventListener('change', e => { setup.saver = e.target.checked; save(); });
$('budget').value = setup.budget;
$('budget').addEventListener('change', e => { setup.budget = Math.max(Number(e.target.value) || 0, 0); save(); });
$('repo').value = setup.repo;
$('repo').addEventListener('change', e => { setup.repo = e.target.value.trim(); save(); });

scan();

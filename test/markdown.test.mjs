import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';

function makeDom() {
  const byId = new Map();
  let usedInnerHTML = false;
  let lastDownload = null;
  const blobs = new Map();
  let seq = 0;

  function makeNode(tag, id = '') {
    const listeners = new Map();
    const attrs = new Map();
    const children = [];
    let innerHTML = '';
    const node = {
      tagName: tag.toUpperCase(),
      id,
      hidden: false,
      disabled: false,
      checked: false,
      value: '',
      textContent: '',
      title: '',
      placeholder: '',
      href: '',
      download: '',
      parentNode: null,
      style: { setProperty() {}, display: '' },
      classList: {
        add() {},
        remove() {},
        toggle() {},
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.get(k) ?? null; },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      append(...items) {
        for (const item of items) {
          if (item && typeof item === 'object') {
            item.parentNode = node;
            children.push(item);
          }
        }
      },
      replaceChildren(...items) {
        children.length = 0;
        node.append(...items);
      },
      before(sibling) {
        sibling.parentNode = node.parentNode;
        if (node.parentNode) {
          const idx = node.parentNode.children.indexOf(node);
          if (idx >= 0) node.parentNode.children.splice(idx, 0, sibling);
        }
        if (sibling.id) byId.set(sibling.id, sibling);
      },
      remove() {
        if (node.parentNode) {
          const idx = node.parentNode.children.indexOf(node);
          if (idx >= 0) node.parentNode.children.splice(idx, 1);
          node.parentNode = null;
        }
      },
      click() {
        if (tag === 'a' && node.download) {
          lastDownload = { filename: node.download, text: blobs.get(node.href) };
        }
        for (const fn of listeners.get('click') ?? []) fn({ target: node });
      },
      children,
      scrollHeight: 0,
      scrollTop: 0,
      clientHeight: 500,
    };
    Object.defineProperty(node, 'innerHTML', {
      get: () => innerHTML,
      set: v => { usedInnerHTML = true; innerHTML = String(v); },
    });
    if (id) byId.set(id, node);
    return node;
  }

  const header = makeNode('header');
  const body = makeNode('body');
  for (const id of ['agents', 'rescan', 'count', 'roster', 'rounds', 'needed', 'fallback', 'judge-field', 'judge', 'saver', 'budget', 'repo', 'open-side', 'close-side', 'side', 'chat-name', 'status', 'tokens', 'stop', 'new', 'chat', 'empty', 'composer', 'input']) {
    const n = makeNode(id === 'composer' ? 'form' : id === 'input' ? 'textarea' : 'div', id);
    if (id === 'stop' || id === 'new') header.append(n);
    else body.append(n);
  }
  const sendBtn = makeNode('button');
  sendBtn.className = 'send';

  const document = {
    body,
    getElementById: id => byId.get(id) ?? null,
    createElement: tag => makeNode(tag),
    querySelector: sel => (sel === '.send' ? sendBtn : null),
    querySelectorAll: () => [],
  };

  let latestSource = null;
  class FakeEventSource {
    constructor(url) {
      this.url = url;
      this.readyState = 1;
      latestSource = this;
    }
    close() { this.readyState = 2; }
  }

  const storage = new Map();
  const context = {
    document,
    localStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    fetch: async path => ({
      ok: true,
      json: async () => (path === '/api/agents' ? [] : { id: 'chat-1' }),
    }),
    EventSource: FakeEventSource,
    Blob: class FakeBlob {
      constructor(parts) { this.text = parts.join(''); }
    },
    URL: {
      createObjectURL: blob => {
        const u = `blob:test/${++seq}`;
        blobs.set(u, blob.text);
        return u;
      },
      revokeObjectURL: u => blobs.delete(u),
    },
    location: { reload() {} },
    setTimeout,
    clearTimeout,
    Date,
    JSON,
    Object,
    Array,
    Number,
    String,
    Set,
    Math,
  };

  return {
    context,
    byId,
    getSource: () => latestSource,
    getDownload: () => lastDownload,
    usedInnerHTML: () => usedInnerHTML,
  };
}

async function bootApp() {
  const code = await readFile(new URL('../public/app.js', import.meta.url), 'utf8');
  const dom = makeDom();
  vm.runInNewContext(code, dom.context, { filename: 'public/app.js' });
  await new Promise(r => setImmediate(r));
  return dom;
}

test('save button is hidden until chat ends and exports safe markdown', async () => {
  const dom = await bootApp();
  const saveBtn = dom.byId.get('save');
  assert.ok(saveBtn, 'expected Save .md button to be inserted');
  assert.equal(saveBtn.hidden, true);

  await dom.context.start('Pick a cache? <script>alert(1)</script>');
  assert.equal(saveBtn.hidden, true);

  const emit = e => dom.getSource().onmessage({ data: JSON.stringify(e) });
  emit({
    type: 'start',
    question: 'Pick a cache? <script>alert(1)</script>',
    members: [
      { id: 'm1', label: 'Agent | A', color: '#111' },
      { id: 'm2', label: 'Agent B', color: '#222' },
    ],
  });
  emit({ type: 'round', round: 0 });
  emit({
    type: 'message',
    member: 'm1',
    round: 0,
    idea: 1,
    ideaTitle: 'LRU | Cache\nwith <tag>',
    body: 'Use LRU.\n```js\nunclosed fence <img src=x onerror=alert(1)>',
    text: 'IDEA: LRU | Cache',
    usage: { input: 10, output: 12 },
    tokens: 22,
  });
  emit({
    type: 'message',
    member: 'm2',
    round: 0,
    idea: 2,
    ideaTitle: 'Redis',
    body: 'Use Redis for shared state.',
    text: 'IDEA: Redis',
    usage: { input: 10, output: 8 },
    tokens: 40,
  });
  emit({
    type: 'board',
    needed: 2,
    board: [
      { id: 1, title: 'LRU | Cache', voters: [] },
      { id: 2, title: 'Redis', voters: [] },
    ],
  });
  emit({ type: 'round', round: 1 });
  emit({
    type: 'message',
    member: 'm1',
    round: 1,
    vote: 1,
    voteTitle: 'LRU | Cache',
    text: 'Keep it simple.\nVOTE: 1',
    usage: { input: 15, output: 5 },
    tokens: 60,
  });
  emit({
    type: 'message',
    member: 'm2',
    round: 1,
    vote: 1,
    voteTitle: 'LRU | Cache',
    text: 'Agreed.\nVOTE: 1',
    usage: { input: 15, output: 5 },
    tokens: 80,
  });
  const finalBoard = [
    { id: 1, title: 'LRU | Cache', voters: ['m1', 'm2'] },
    { id: 2, title: 'Redis', voters: [] },
  ];
  emit({ type: 'board', needed: 2, board: finalBoard });
  assert.equal(saveBtn.hidden, true);

  emit({
    type: 'done',
    idea: { id: 1, title: 'LRU | Cache', body: 'Use LRU.', by: 'Agent | A' },
    how: 'Agreed: 2 of 2 votes in round 1.',
    tokens: 80,
  });

  assert.equal(saveBtn.hidden, false);
  assert.equal(dom.usedInnerHTML(), false);

  saveBtn.click();
  const dl = dom.getDownload();
  assert.ok(dl);
  assert.equal(dl.filename, 'huddle-pick-a-cache-script-alert-1-script.md');
  assert.match(dl.text, /^# Pick a cache\? <script>alert\(1\)<\/script>/);
  assert.match(dl.text, /> ```js\n> unclosed fence/);
  assert.match(dl.text, /\| #1 LRU \\\| Cache \| 2\/2 \| Agent \\\| A, Agent B \|/);
  assert.match(dl.text, /## Winner\n\n### ✅ #1 LRU \| Cache/);
  assert.match(dl.text, /Agreed: 2 of 2 votes in round 1\. Proposed by Agent \| A\./);
});

test('save button also appears and exports result when stopped early', async () => {
  const dom = await bootApp();
  const saveBtn = dom.byId.get('save');
  await dom.context.start('Test stop');
  const emit = e => dom.getSource().onmessage({ data: JSON.stringify(e) });
  emit({ type: 'start', members: [{ id: 'm1', label: 'A', color: '#111' }, { id: 'm2', label: 'B', color: '#222' }] });
  emit({ type: 'stopped', reason: 'Stopped by user.', tokens: 0 });
  assert.equal(saveBtn.hidden, false);
  saveBtn.click();
  const dl = dom.getDownload();
  assert.equal(dl.filename, 'huddle-test-stop.md');
  assert.match(dl.text, /## Vote count\n\n\*No votes recorded\.\*/);
  assert.match(dl.text, /## Result\n\nStopped by user\./);
});

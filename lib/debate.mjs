// The debate: everyone proposes, then discusses and votes until enough agree.
// It knows nothing about CLIs or HTTP: `ask(member, prompt, signal)` does the talking.

export const HARD_ROUND_CAP = 20; // "until agreed" still has to end somewhere
const STUCK_AFTER = 3; // identical votes this many rounds in a row means nobody is moving

const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function parseProposal(text) {
  const m = text.match(/^[*#\s]*IDEA[*\s]*:\s*(.+)$/im);
  const title = (m?.[1] ?? text.split('\n').find(l => l.trim()) ?? 'Untitled idea').replace(/[*_#`]/g, '').trim();
  const body = (m ? text.replace(m[0], '') : text).trim();
  return { title: clip(title, 120), body };
}

export function parseVote(text, ideas) {
  // The last VOTE/NEW line wins: agents sometimes quote the format before answering.
  const fresh = [...text.matchAll(/^[*\s>]*NEW(?:\s+IDEA)?[*\s]*:\s*(.+)$/gim)].pop();
  const vote = [...text.matchAll(/^[*\s>]*VOTE[*\s]*:[*\s]*(?:IDEA\s*)?#?\s*(\d+)/gim)].pop();
  if (fresh && (!vote || fresh.index > vote.index)) return { newTitle: clip(fresh[1].replace(/[*_`]/g, '').trim(), 120) };
  const id = Number(vote?.[1]);
  return ideas.some(i => i.id === id) ? { id } : {};
}

export function tally(votes, ideas) {
  return ideas
    .map(i => ({ ...i, voters: Object.keys(votes).filter(m => votes[m] === i.id) }))
    .sort((a, b) => b.voters.length - a.voters.length || a.id - b.id);
}

// The bar for those who could answer: the same N−x the user chose, never under a majority, never under 2.
export function bar(needed, total, active) {
  return Math.max(needed - (total - active), Math.floor(active / 2) + 1, 2);
}

// The winner needs `needed` votes and no other idea may match it.
export function winner(board, needed) {
  const [top, second] = board;
  return top && top.voters.length >= needed && top.voters.length > (second?.voters.length ?? 0) ? top : null;
}

function style(config) {
  return config.saver
    ? 'Be very short: under 80 words. No greetings, no praise, no restating the question.'
    : 'Be direct: under 250 words.';
}

function ideaList(ideas, config) {
  return ideas.map(i => `#${i.id} ${i.title} (by ${i.by})${i.body ? `\n   ${clip(i.body.replace(/\s+/g, ' '), config.saver ? 200 : 600)}` : ''}`).join('\n');
}

export function proposalPrompt(state, member) {
  const { config } = state;
  return `You are ${member.label}, in a group chat with ${config.members.length - 1} other AI agent(s).
Question from the user:
${config.question}
${config.repo ? 'You may read files in the current folder. Do not change anything.\n' : ''}${state.notes.map(n => `The user added: ${n}`).join('\n')}
Propose your single best idea. ${style(config)}
Reply in exactly this format:
IDEA: <one line title>
<why it is the best choice>`;
}

export function votePrompt(state, member, last) {
  const { config } = state;
  // Token saver: only the latest round is resent, trimmed. Otherwise the whole chat.
  const seen = config.saver ? last : state.history;
  return `You are ${member.label}, in a group chat of AI agents trying to agree.
Question from the user:
${config.question}
${state.notes.map(n => `The user added: ${n}`).join('\n')}
Ideas on the table:
${ideaList(state.ideas, config)}

${config.saver ? 'Last round' : 'Chat so far'}:
${seen.map(h => `${h.label}: ${clip(h.text.replace(/\s+/g, ' '), config.saver ? 300 : 1500)}`).join('\n')}

Round ${state.round}. The group needs ${config.needed} of ${config.members.length} votes for one idea.
Say what is wrong or right, then vote. Change your vote if another idea is better, even if it is not yours.
${style(config)}
End with one line: VOTE: <idea number>
Only if no listed idea is good enough, end instead with: NEW: <one line title of a better or merged idea>`;
}

// One member speaks. A failure is shown in the chat and never stops the others.
export function createRoom(config, { ask, emit, signal }) {
  const room = {
    tokens: 0,
    failed: new Set(),
    overBudget: () => config.budget > 0 && room.tokens >= config.budget,
    everyone: async fn => (await Promise.all(config.members.map(fn))).filter(Boolean),
    async speak(member, prompt, after, round) {
      emit({ type: 'typing', member: member.id });
      try {
        const { text, usage } = await ask(member, prompt, signal);
        if (!text) throw new Error('empty reply');
        room.failed.delete(member.id);
        room.tokens += usage.input + usage.output;
        const extra = after(text);
        emit({ type: 'message', member: member.id, text, usage, round, tokens: room.tokens, ...extra });
        return { label: member.label, text };
      } catch (e) {
        if (signal.aborted) return null;
        room.failed.add(member.id);
        emit({ type: 'error', member: member.id, text: e.message.slice(0, 600) });
        return null;
      }
    },
  };
  return room;
}

export async function runDebate(config, { ask, emit, signal, waitForUser, notes = [] }) {
  // `notes` is shared with the caller, so the user can speak up while agents are still talking.
  const state = { config, ideas: [], history: [], notes, votes: {}, round: 0 };
  const room = createRoom(config, { ask, emit, signal });
  const { failed, everyone, overBudget } = room;
  const speak = (member, prompt, after) => room.speak(member, prompt, after, state.round);
  let needed = config.needed;

  const addIdea = (title, body, by) => {
    const same = state.ideas.find(i => i.title.toLowerCase() === title.toLowerCase());
    if (same) return same;
    const idea = { id: state.ideas.length + 1, title, body, by };
    state.ideas.push(idea);
    return idea;
  };

  const finish = (idea, how, reason = '') => emit({ type: 'done', idea, how, reason, tokens: room.tokens });

  async function round(last) {
    state.round += 1;
    emit({ type: 'round', round: state.round });
    const replies = await everyone(member => {
      // Prompts are built before anyone answers, so all members vote on the same list.
      return speak(member, votePrompt(state, member, last), text => {
        const v = parseVote(text, state.ideas);
        const id = v.newTitle ? addIdea(v.newTitle, '', member.label).id : v.id;
        if (id) state.votes[member.id] = id;
        return { vote: id ?? null, voteTitle: state.ideas.find(i => i.id === id)?.title };
      });
    });
    state.history.push(...replies);
    failed.forEach(id => delete state.votes[id]);
    const active = config.members.length - failed.size;
    needed = bar(config.needed, config.members.length, active);
    if (failed.size) emit({ type: 'system', text: `${failed.size} member(s) could not answer. ${needed} of ${active} votes now decide.` });
    emit({ type: 'board', board: tally(state.votes, state.ideas), needed });
    return replies;
  }

  emit({ type: 'round', round: 0 });
  let last = await everyone(member => speak(member, proposalPrompt(state, member), text => {
    const { title, body } = parseProposal(text);
    const idea = addIdea(title, body, member.label);
    return { idea: idea.id, ideaTitle: idea.title, body };
  }));
  state.history.push(...last);
  if (signal.aborted) return emit({ type: 'stopped', tokens: room.tokens });
  if (!state.ideas.length) return emit({ type: 'stopped', tokens: room.tokens, reason: 'Nobody could answer. Check the errors above.' });
  emit({ type: 'board', board: tally(state.votes, state.ideas), needed: config.needed });

  let limit = config.rounds || HARD_ROUND_CAP;
  let previous = '', same = 0;

  for (;;) {
    let why = '';
    while (!why) {
      if (overBudget()) { why = `Token budget of ${config.budget} reached.`; break; }
      if (state.round >= limit) { why = `No agreement after ${state.round} round(s).`; break; }
      const replies = await round(last);
      if (signal.aborted) return emit({ type: 'stopped', tokens: room.tokens });
      const board = tally(state.votes, state.ideas);
      const won = winner(board, needed);
      if (won) return finish(won, `Agreed: ${won.voters.length} of ${config.members.length - failed.size} votes in round ${state.round}.`);
      if (!replies.length) { why = 'Every agent failed this round.'; break; }
      last = replies;
      const snapshot = JSON.stringify([state.votes, state.ideas.length]);
      same = snapshot === previous ? same + 1 : 1;
      previous = snapshot;
      if (!config.rounds && same >= STUCK_AFTER) why = `Nobody has changed their vote for ${STUCK_AFTER} rounds.`;
    }

    if (config.fallback === 'judge' && !overBudget()) {
      const judge = config.members.find(m => m.id === config.judge) ?? config.members[0];
      emit({ type: 'system', text: `${why} ${judge.label} decides.` });
      let picked = null, reason = '';
      await speak(judge, `You are the judge. The group could not agree.
Question: ${config.question}
Ideas:
${ideaList(state.ideas, config)}
Current votes: ${tally(state.votes, state.ideas).map(i => `#${i.id}=${i.voters.length}`).join(' ')}
Pick the best one. ${style(config)}
End with one line: VOTE: <idea number>`, text => {
        const v = parseVote(text, state.ideas);
        picked = state.ideas.find(i => i.id === v.id) ?? null;
        reason = text;
        return { vote: v.id ?? null, judge: true };
      });
      if (signal.aborted) return emit({ type: 'stopped', tokens: room.tokens });
      if (picked) return finish(picked, `Decided by ${judge.label}.`, reason);
      why = 'The judge did not pick an idea.';
    }

    // Hand it to the user: pick an idea, or add a comment and run one more round.
    emit({ type: 'stuck', why, board: tally(state.votes, state.ideas) });
    const choice = await waitForUser();
    if (!choice || signal.aborted) return emit({ type: 'stopped', tokens: room.tokens });
    if (choice.pick) {
      const idea = state.ideas.find(i => i.id === choice.pick);
      if (idea) return finish(idea, 'Decided by you.');
    }
    if (choice.note) {
      state.notes.push(clip(choice.note, 1000));
      emit({ type: 'you', text: choice.note });
    }
    // The user asked for another round, so it runs even past the budget or round limit.
    if (overBudget()) config.budget = 0;
    limit = state.round + 1;
    same = 0;
  }
}

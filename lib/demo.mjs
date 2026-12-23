// Scripted replies for the free Demo agent. No network, no tokens.
const PITCH = {
  optimist: ['Ship a tiny version this week', 'Real users beat guesses. Put the smallest useful version in front of ten people.'],
  skeptic: ['Test the riskiest assumption first', 'If the core assumption is wrong, everything built on it is wasted.'],
  builder: ['Build one end-to-end slice', 'One thin path through the whole system exposes the hard parts early.'],
};

export async function demoAsk(member, prompt, signal) {
  await new Promise((ok, no) => {
    const timer = setTimeout(ok, Number(process.env.HUDDLE_DEMO_DELAY ?? 700 + Math.random() * 900));
    signal?.addEventListener('abort', () => { clearTimeout(timer); no(new Error('stopped')); }, { once: true });
  });
  const [title, why] = PITCH[member.model] ?? PITCH.builder;
  const usage = { input: 0, output: 0 };
  if (prompt.includes('<diff>')) return { text: demoReview(member.model, prompt), usage };
  if (prompt.includes('Propose your single best idea')) return { text: `IDEA: ${title}\n${why}`, usage };
  const ids = [...prompt.matchAll(/^#(\d+) (.+?) \(by /gm)].map(m => ({ id: m[1], title: m[2] }));
  const round = Number(prompt.match(/Round (\d+)\./)?.[1] ?? 1);
  // Everyone holds their ground in round 1, then comes round to the riskiest-assumption idea.
  const target = (round < 2 && ids.find(i => i.title === title)) || ids.find(i => i.title === PITCH.skeptic[0]) || ids[0];
  const line = round < 2 ? `I still think "${title.toLowerCase()}" wins. ${why}` : `Fair point. "${target.title}" should come first; the rest follows from it.`;
  return { text: `${line}\nVOTE: ${target.id}`, usage };
}

// Made-up findings, labelled as such, so review mode can be tried without an account.
function demoReview(persona, prompt) {
  const file = prompt.match(/^=== (.+)$/m)?.[1] ?? 'file';
  const line = prompt.match(/^ *(\d+) \+ /m)?.[1] ?? 1;
  const listed = [...prompt.matchAll(/^#(\d+) \[\w+\] \S+ (.+)$/gm)];
  if (!listed.length) {
    const [severity, title] = {
      skeptic: ['high', 'Demo finding: empty input is not handled'],
      builder: ['medium', 'Demo finding: the new path has no test'],
    }[persona] ?? ['low', 'Demo finding: a name could be clearer'];
    return `FINDING: ${file}:${line} | ${severity} | ${title}\nScripted by the Demo agent; it did not read your code.`;
  }
  return listed.map(([, id, title]) => {
    const real = /empty input/.test(title) || (/no test/.test(title) && persona === 'builder');
    return `${id}: ${real ? 'REAL' : 'FALSE'} - scripted demo answer`;
  }).join('\n');
}

import { createHash } from 'node:crypto';

function tag(seed, label, size = 8) {
  return createHash('sha256').update(seed + '/' + label).digest('hex').slice(0, size).toUpperCase();
}

// Each arm gets identically structured but independently salted facts and traces.
// Neither quiz contains the expected values. Line numbers avoid positional clues.
export function workload(seed, lines = 1300, followups = 0) {
  const id = key => tag(seed, key);
  const facts = [
    ['project', 'PX-' + id('project')], ['freeze', 'hold-' + id('freeze')],
    ['route', 'route-' + id('route')], ['revision', 'R-' + id('revision')],
    ['locale', 'L-' + id('locale')], ['rollback', 'rb-' + id('rollback')],
    ['audit', 'audit-' + id('audit')], ['owner', 'team-' + id('owner')],
    ['batch', 'job-' + id('batch')], ['gate', 'check-' + id('gate')],
  ];
  const updates = [
    [0, 1], [2], [4], [3, 5], [6], [7, 8], [9],
  ];
  const turns = updates.map((keys, i) => {
    const ledger = Array.from({ length: lines }, (_, n) =>
      'row ' + (i * lines + n + 1) + ' shard=' + tag(seed, 's' + i + '-' + n, 4) +
      ' stamp=' + tag(seed, 't' + i + '-' + n, 12) + ' state=ok').join('\n');
    const update = keys.map(k => facts[k].join('=')).join(', ');
    const revision = i === 0 ? ', revision=R-' + id('obsolete') :
      i === 3 ? ' (the new revision supersedes the first revision)' : '';
    return {
      prompt: 'Review ' + id('run') + ', batch ' + (i + 1) + ' of 7. This is a synthetic data migration review. ' +
        'Keep the latest release manifest across batches. Each MANIFEST adds or supersedes fields. ' +
        'Keep every current field value exactly. Successful row traces are disposable after review. ' +
        'Do not use files, shell, network, or external tools. Reply briefly with this batch number and whether any row failed.\n' +
        'MANIFEST ' + update + revision + '\nTRACE\n' + ledger + '\nEND TRACE. Close this batch now.',
    };
  });
  const quiz = keys => ({
    prompt: 'Use only this conversation. No files, shell, network, or external tools. ' +
      'Return one JSON object with the exact current manifest values for these fields, no commentary: ' +
      keys.map(i => facts[i][0]).join(', '),
    answers: Object.fromEntries(keys.map(i => facts[i])),
  });
  for (let i = 0; i < followups; i++) {
    const code = tag(seed, 'receipt' + i);
    turns.push({ prompt: 'Health check ' + (i + 1) + ' for the same migration. No field changes. ' +
      'Use no external tools. Acknowledge only this receipt code: ' + code });
  }
  // The second quiz cannot copy values from the first reply.
  return [...turns, quiz([1, 3, 4, 7, 9]), quiz([0, 2, 5, 6, 8])];
}

export function grade(answer, expected) {
  if (!expected) return null;
  let actual;
  try { actual = JSON.parse(answer.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '')); } catch { actual = null; }
  const missed = Object.keys(expected).filter(k => actual?.[k] !== expected[k]);
  const total = Object.keys(expected).length;
  return { correct: total - missed.length, total, missed, validJSON: !!actual && !Array.isArray(actual) && typeof actual === 'object' };
}

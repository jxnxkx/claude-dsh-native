#!/usr/bin/env node
// Offline replay of the archived counters. Never import the billable runner.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const header = 'run,arm,turn,client,requests,cache_hit,cache_miss,output,last_prompt,elapsed_ms,' +
  'compress_attempts,applied,nudge_T1,decompress,correct,questions,missed,offpeak_cny';
const fields = header.split(',');
const digest = 'ae1878f8ed089f4146e44fab7b144b2bef4cf1b1a25f528dc60aaf055313e638';

// Fixed Windows observations, not invariants for future sessions.
// run, arm, turns, T1 reminders, compress calls, confirmed folds, final input, off-peak CNY
const baseline = [
  ['r1', 'native',  9, 0, 0, 0, 211583, 0.231990],
  ['r1', 'bili',    9, 1, 1, 1, 129415, 0.299014],
  ['r1', 'early',   9, 1, 4, 4, 103378, 0.394981],
  ['r2', 'native', 41, 0, 0, 0, 213288, 0.375750],
  ['r2', 'bili',   41, 4, 0, 0, 221426, 0.399362],
  ['r2', 'early',  41, 3, 2, 2, 106688, 0.420189],
  ['r3', 'native',  9, 0, 0, 0, 212043, 0.233176],
  ['r3', 'bili',    9, 1, 1, 1, 130229, 0.294567],
  ['r3', 'early',   9, 5, 0, 0, 218511, 0.254008],
];

// Freeze the historical rates in fen per million tokens. Round once per scope.
function price(hit, miss, output) {
  const fen = 2 * hit + 100 * miss + 400 * output;
  if (!Number.isSafeInteger(fen)) throw Error('Invalid token totals');
  return Math.round(fen / 100) / 1e6;
}

function parseTurn(line, run, arm, turn, turns) {
  const id = run + '/' + arm + ' turn ' + turn;
  const values = line.split(','); // This fixed schema has no quoted fields.
  if (values.length !== fields.length) throw Error(id + ' invalid column count');
  const row = Object.fromEntries(fields.map((field, i) => [field, values[i]]));
  if (row.run !== run || row.arm !== arm || row.turn !== String(turn)) throw Error('Expected ' + id);
  if (row.client !== (turn % 2 ? 'claude' : 'codex')) throw Error(id + ' unexpected client');
  for (const key of fields.slice(4, 14)) {
    if (!/^(0|[1-9]\d*)$/.test(row[key]) || !Number.isSafeInteger(Number(row[key]))) {
      throw Error(id + ' invalid ' + key);
    }
    row[key] = Number(row[key]);
  }
  const input = row.cache_hit + row.cache_miss;
  if (!row.requests || !row.last_prompt || row.last_prompt > input ||
      (row.requests === 1 && row.last_prompt !== input)) throw Error(id + ' inconsistent usage');
  if (row.applied > row.compress_attempts) throw Error(id + ' applied without compress call');
  // Only the last two turns were scored. The CSV contains counts, not raw replies.
  const expected = turn > turns - 2 ? '5' : '';
  if (row.correct !== expected || row.questions !== expected || row.missed !== '') {
    throw Error(id + ' unexpected quiz score');
  }
  if (row.offpeak_cny !== price(row.cache_hit, row.cache_miss, row.output).toFixed(6)) {
    throw Error(id + ' incorrect offpeak_cny');
  }
  return row;
}

function summarize(rows) {
  const sum = key => rows.reduce((n, row) => n + Number(row[key]), 0);
  const hit = sum('cache_hit'), miss = sum('cache_miss'), output = sum('output');
  return {
    turns: rows.length, requests: sum('requests'), input: hit + miss, output,
    correct: sum('correct'), questions: sum('questions'), nudgesT1: sum('nudge_T1'),
    compress: sum('compress_attempts'), applied: sum('applied'), decompress: sum('decompress'),
    offPeakCNY: price(hit, miss, output),
  };
}

export function checkResults(csv) {
  const normalized = csv.replaceAll('\r\n', '\n').replace(/\n$/, '');
  const [columns, ...lines] = normalized.split('\n');
  if (columns !== header) throw Error('Unexpected CSV header');
  if (lines.length !== 177) throw Error('Expected 177 turns');
  const rows = [], sessions = [];
  for (const [run, arm, turns, nudgesT1, compress, applied, lastPrompt, offPeakCNY] of baseline) {
    const group = lines.slice(rows.length, rows.length + turns)
      .map((line, i) => parseTurn(line, run, arm, i + 1, turns));
    const stats = { ...summarize(group), lastPrompt: group.at(-1).last_prompt };
    const expected = { nudgesT1, compress, applied, decompress: 0, lastPrompt, offPeakCNY };
    for (const [key, value] of Object.entries(expected)) {
      if (stats[key] !== value) throw Error(run + '/' + arm + ' unexpected ' + key);
    }
    rows.push(...group);
    sessions.push({ run, arm, ...stats });
  }
  const totals = summarize(rows);
  if (totals.requests !== 185 || totals.input !== 27898449 || totals.output !== 29419 ||
      totals.correct !== 90 || totals.questions !== 90 || totals.offPeakCNY !== 2.903037) {
    throw Error('Unexpected experiment totals');
  }
  // Also catch changes invisible in aggregates, e.g. a reminder moved one turn.
  if (createHash('sha256').update(normalized).digest('hex') !== digest) throw Error('CSV checksum mismatch');
  return { totals, sessions };
}

if (import.meta.main) {
  try {
    const csv = readFileSync(new URL('./results/2026-12-15.csv', import.meta.url), 'utf8');
    const { totals, sessions } = checkResults(csv);
    console.log(JSON.stringify({ sessions: sessions.length, ...totals }));
  } catch (err) {
    console.error('check-results: ' + err.message);
    process.exitCode = 1;
  }
}

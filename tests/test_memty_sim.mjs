// Unit tests for the demo simulation library (lib/memty-sim.ts).
// Run with: npm run test:sim
// (node --experimental-strip-types --test tests/test_memty_sim.mjs)
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  PROVIDERS,
  cliQuote,
  compileCapsule,
  extractProposals,
  looksLikeCredential,
  recall,
  seedVault,
} from '../lib/memty-sim.ts';

const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const provider = (id) => PROVIDERS.find((p) => p.id === id);
const CLOUD = provider('chatgpt');
const LOCAL = provider('ollama');

function fact(slot, value, sensitivity = 'PUBLIC', createdAt = NOW) {
  return {
    id: `f_${slot}`,
    namespace: 'test',
    slot,
    value,
    sensitivity,
    verification: 'USER_CONFIRMED',
    contextId: null,
    createdAt,
    history: [{ value, at: createdAt }],
  };
}

// Kept in sync with SAMPLE_REPLY in components/workspace/workspace.tsx, the
// opening ChatGPT reply in the demo workspace.
const SAMPLE_REPLY = `Here’s the setup we agreed on for the storefront:

- Frontend: Next.js 15 on Vercel
- Auth: Clerk with Google sign-in
- Queue: Upstash Redis
- Error tracking: Sentry
- Payments API key: sk-proj-demoNOTaREALkey000

We deploy to Vercel from the main branch. Want the checkout flow next?`;

/* compileCapsule ---------------------------------------------------- */

test('compileCapsule redacts CONFIDENTIAL facts for a cloud provider', () => {
  const facts = [fact('database', 'PostgreSQL 16'), fact('client', 'Acme Health', 'CONFIDENTIAL')];
  const capsule = compileCapsule(facts, CLOUD, new Set());
  assert.equal(capsule.ok, true);
  assert.equal(capsule.redacted, 1);
  assert.match(capsule.text, /^\[Memty context\]\n1\. Database: PostgreSQL 16\n2\. Client: \[private\]\n\[\/Memty\]$/);
  assert.doesNotMatch(capsule.text, /Acme/);
});

test('compileCapsule shows CONFIDENTIAL facts to a local provider', () => {
  const facts = [fact('client', 'Acme Health', 'CONFIDENTIAL')];
  const capsule = compileCapsule(facts, LOCAL, new Set());
  assert.equal(capsule.ok, true);
  assert.equal(capsule.redacted, 0);
  assert.match(capsule.text, /1\. Client: Acme Health/);
});

test('compileCapsule shows CONFIDENTIAL facts to a trusted cloud provider', () => {
  const capsule = compileCapsule([fact('client', 'Acme Health', 'CONFIDENTIAL')], CLOUD, new Set(['chatgpt']));
  assert.match(capsule.text, /Client: Acme Health/);
});

test('compileCapsule withholds INTERNAL facts from an untrusted cloud provider', () => {
  const facts = [fact('roadmap', 'March launch', 'INTERNAL'), fact('editor', 'VS Code')];
  const capsule = compileCapsule(facts, CLOUD, new Set());
  assert.equal(capsule.ok, true);
  assert.doesNotMatch(capsule.text, /March/);
  assert.equal(capsule.omitted, 1);
  assert.match(compileCapsule(facts, LOCAL, new Set()).text, /Roadmap: March launch/);
});

test('compileCapsule stops on a SECRET fact for a cloud provider', () => {
  const secret = fact('api_key', 'sk-proj-abcdefghijklmnop', 'SECRET');
  const facts = [fact('database', 'PostgreSQL 16'), secret];
  const capsule = compileCapsule(facts, CLOUD, new Set(['chatgpt']));
  assert.equal(capsule.ok, false);
  assert.equal(capsule.stoppedBy, secret);
  assert.equal(capsule.text, '');
  assert.equal(capsule.included.length, 0);
  assert.equal(capsule.omitted, 2);
});

test('compileCapsule lets a SECRET fact through to a local provider', () => {
  const capsule = compileCapsule([fact('api_key', 'sk-proj-abcdefghijklmnop', 'SECRET')], LOCAL, new Set());
  assert.equal(capsule.ok, true);
  assert.equal(capsule.stoppedBy, null);
});

test('compileCapsule cuts whole lines off at the token budget', () => {
  const facts = Array.from({ length: 10 }, (_, i) => fact(`item_${i}`, `value number ${i} with some words`));
  const full = compileCapsule(facts, CLOUD, new Set());
  const capsule = compileCapsule(facts, CLOUD, new Set(), 40);
  assert.equal(capsule.ok, true);
  assert.ok(capsule.included.length > 0 && capsule.included.length < facts.length);
  assert.ok(capsule.tokens <= 40, `tokens ${capsule.tokens} over budget`);
  assert.equal(capsule.omitted, facts.length - capsule.included.length);
  const lines = capsule.text.split('\n');
  assert.equal(lines[0], '[Memty context]');
  assert.equal(lines.at(-1), '[/Memty]');
  // Every kept line is a complete line from the unbudgeted capsule.
  for (const line of lines) assert.ok(full.text.split('\n').includes(line), `partial line: ${line}`);
});

test('compileCapsule returns empty text when nothing fits', () => {
  const capsule = compileCapsule([fact('note', 'a fairly long value that cannot fit')], CLOUD, new Set(), 1);
  assert.equal(capsule.ok, true);
  assert.equal(capsule.text, '');
  assert.equal(capsule.tokens, 0);
});

/* recall ------------------------------------------------------------ */

test('recall ranks the Database fact first for a database question', () => {
  const vault = seedVault(NOW);
  const results = recall(vault.facts, 'Which database are we on?');
  assert.ok(results.length > 0);
  assert.equal(results[0].slot, 'database');
});

test('recall breaks score ties by newest fact', () => {
  const older = fact('database', 'PostgreSQL', 'PUBLIC', NOW - 1000);
  const newer = fact('deploy_target', 'Fly.io', 'PUBLIC', NOW);
  // "database" and "target" each match one fact equally.
  assert.deepEqual(recall([older, newer], 'database target').map((f) => f.slot), ['deploy_target', 'database']);
});

test('recall returns the newest facts for an empty question', () => {
  const vault = seedVault(NOW);
  const results = recall(vault.facts, '', 3);
  assert.equal(results.length, 3);
  const newest = [...vault.facts].sort((a, b) => b.createdAt - a.createdAt).slice(0, 3);
  assert.deepEqual(results.map((f) => f.slot), newest.map((f) => f.slot));
  // Stop words only count as an empty question too.
  assert.deepEqual(recall(vault.facts, 'what is the', 3).map((f) => f.slot), newest.map((f) => f.slot));
});

test('recall returns nothing when no fact matches', () => {
  assert.deepEqual(recall(seedVault(NOW).facts, 'kubernetes helm'), []);
});

test('seedVault uses the given time', () => {
  const vault = seedVault(NOW);
  assert.ok(vault.facts.every((f) => f.createdAt <= NOW && f.createdAt > NOW - 2 * 86_400_000));
  assert.ok(vault.contexts.every((c) => c.factIds.length > 0));
});

/* extractProposals -------------------------------------------------- */

test('extractProposals finds the facts in the demo opening reply', () => {
  const proposals = extractProposals(SAMPLE_REPLY);
  const byTitle = Object.fromEntries(proposals.map((p) => [p.title, p]));
  assert.equal(byTitle.Frontend?.value, 'Next.js 15 on Vercel');
  assert.equal(byTitle.Auth?.value, 'Clerk with Google sign-in');
  assert.equal(byTitle.Queue?.value, 'Upstash Redis');
  assert.equal(byTitle['Error tracking']?.value, 'Sentry');
  assert.equal(byTitle['Payments API key']?.sensitivity, 'SECRET');
  assert.ok(byTitle['Payments API key'].note);
  assert.equal(byTitle.Frontend.sensitivity, 'PUBLIC');
});

test('extractProposals skips the heading line and the trailing question', () => {
  const proposals = extractProposals(SAMPLE_REPLY);
  assert.ok(!proposals.some((p) => /checkout flow/i.test(p.value)), 'question was proposed');
  assert.ok(!proposals.some((p) => /setup we agreed/i.test(p.value)), 'heading was proposed');
  assert.ok(proposals.some((p) => p.title === 'Deploy target' && /Vercel/.test(p.value)));
});

test('extractProposals turns a fenced code block into a one-line summary', () => {
  const text = 'Run this:\n```ts\nconst a = 1;\nconst b = 2;\nconsole.log(a + b);\n```\nDatabase: SQLite';
  const proposals = extractProposals(text);
  const code = proposals.find((p) => p.title === 'Code');
  assert.ok(code, 'no code summary');
  assert.equal(code.value, 'ts snippet, 3 lines (summarized, not copied)');
  assert.ok(!proposals.some((p) => /console\.log/.test(p.value)), 'raw code was copied');
  assert.ok(proposals.some((p) => p.title === 'Database' && p.value === 'SQLite'));
});

test('extractProposals drops duplicates', () => {
  const proposals = extractProposals('- Queue: Redis\n- Queue: Redis');
  assert.equal(proposals.length, 1);
});

/* looksLikeCredential ----------------------------------------------- */

test('looksLikeCredential flags common key formats', () => {
  for (const value of [
    'sk-proj-demoNOTaREALkey000',
    'sk_live_abcdefgh1234',
    'ghp_abcdefghijklmnopqrstuvwx',
    'AKIAABCDEFGHIJKLMNOP',
    'AIzaSyAbcdefghijklmnopqrstuv',
    '-----BEGIN RSA PRIVATE KEY-----',
    'password: hunter22',
    'API key = abcd1234',
  ]) {
    assert.equal(looksLikeCredential(value), true, value);
  }
});

test('looksLikeCredential leaves ordinary text alone', () => {
  for (const value of [
    'PostgreSQL 16 on Neon',
    'Fly.io, two regions (iad, fra)',
    'sk-short',
    'We rotate the password monthly',
    'The secret is consistency',
  ]) {
    assert.equal(looksLikeCredential(value), false, value);
  }
});

/* cliQuote ---------------------------------------------------------- */

test('cliQuote leaves simple values bare', () => {
  assert.equal(cliQuote('work.billing-api'), 'work.billing-api');
  assert.equal(cliQuote('user@example.com'), 'user@example.com');
  assert.equal(cliQuote('a/b_c'), 'a/b_c');
});

test('cliQuote double-quotes and escapes everything else', () => {
  assert.equal(cliQuote('PostgreSQL 16'), '"PostgreSQL 16"');
  assert.equal(cliQuote('say "hi"'), '"say \\"hi\\""');
  assert.equal(cliQuote('$HOME'), '"\\$HOME"');
  assert.equal(cliQuote('a`b'), '"a\\`b"');
  assert.equal(cliQuote('back\\slash'), '"back\\\\slash"');
  assert.equal(cliQuote(''), '""');
});

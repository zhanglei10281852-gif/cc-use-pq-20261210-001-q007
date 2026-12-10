import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Archive } from '../src/evidence/archive.mjs';
import { VocabRegistry } from '../src/contract/vocab-registry.mjs';
import { legacyVocab, normalizeVocab, vocabDigest } from '../src/contract/vocab.mjs';
import { assess } from '../src/release/assess.mjs';
import { review } from '../src/evidence/review.mjs';
import { compareReports } from '../src/release/history.mjs';
import { operatorNote } from '../src/evidence/operator-note.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const suitePath = 'fixtures/intake.json';
const referencePath = 'build/reference.elf';
const pv2VocabPath = 'fixtures/vocab/pv2-vocab-v2.json';

async function workspace(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-vocab-lab-'));
  t.after(() => rm(path, { force: true, recursive: true }));
  return path;
}

async function setup(t) {
  const root = await workspace(t);
  const archive = new Archive(join(root, 'evidence'));
  const registry = new VocabRegistry(join(root, 'vocabs'));
  const registered = await registry.register(pv2VocabPath);
  const candidateVocab = await registry.resolve(registered.digest);
  const referenceVocab = legacyVocab();
  return { root, archive, registry, referenceVocab, candidateVocab };
}

test('a controller library rename is approved per vocabulary while raw probe names and labels survive', async (t) => {
  const { archive, referenceVocab, candidateVocab } = await setup(t);
  const result = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-rollout.elf',
    referenceVocab, candidateVocab,
  });
  assert.equal(result.outcome, 'created');
  const { report } = result;
  assert.equal(report.schema, 2);
  assert.equal(report.summary.decision, 'approved');
  assert.deepEqual(report.summary.findings, {
    unchanged: 0, 'name-only-change': 5, 'real-diversion': 0, insufficient: 0, 'evidence-conflict': 0,
  });
  assert.equal(report.vocabs.reference.digest, vocabDigest(referenceVocab));
  assert.equal(report.vocabs.candidate.digest, vocabDigest(candidateVocab));
  const mixed = report.cases.find(({ id }) => id === 'mixed-stock');
  assert.equal(mixed.finding, 'name-only-change');
  assert.equal(mixed.pathChanged, false);
  assert.equal(mixed.candidate.analysis.route, 'mixed');
  assert.equal(mixed.candidate.analysis.outputLabel, 'optical');
  assert.deepEqual(mixed.labelRenames, [{ station: 'mixed', reference: 'mixed', candidate: 'optical' }]);
  assert.deepEqual(mixed.candidate.analysis.cueSymbols,
    ['scan_cycle_open', 'scan_confirmed', 'blend_feed', 'route_locked', 'scan_cycle_close']);
  const verified = await review(archive, report.id);
  assert.equal(verified.status, 'verified');
  const note = await operatorNote(archive, report.id);
  assert.ok(note.includes('仅名称变化'));
  assert.ok(note.includes('blend_feed'));
  assert.ok(note.includes('按词表归属输出标签 `optical`'));
});

test('a true physical diversion is blocked even when probe and output consistently describe one station', async (t) => {
  const { archive, referenceVocab, candidateVocab } = await setup(t);
  const { report } = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-misroute.elf',
    referenceVocab, candidateVocab,
  });
  assert.equal(report.summary.decision, 'blocked');
  assert.equal(report.summary.findings['real-diversion'], 1);
  const mixed = report.cases.find(({ id }) => id === 'mixed-stock');
  assert.equal(mixed.finding, 'real-diversion');
  assert.equal(mixed.candidate.analysis.route, 'optical');
  assert.equal(mixed.candidate.analysis.outputLabel, 'photovoltaic');
  assert.equal(mixed.candidate.analysis.state, 'verified');
  assert.ok(mixed.reasons.some((r) => r.code === 'route'));
});

test('incompatible trace and output stations produce an evidence-conflict finding and no conclusion', async (t) => {
  const { archive, referenceVocab, candidateVocab } = await setup(t);
  const { report } = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-conflict.elf',
    referenceVocab, candidateVocab,
  });
  assert.equal(report.summary.decision, 'inconclusive');
  assert.equal(report.summary.findings['evidence-conflict'], 1);
  const reflective = report.cases.find(({ id }) => id === 'reflective');
  assert.equal(reflective.finding, 'evidence-conflict');
  assert.equal(reflective.candidate.analysis.issueCounts['route-output-conflict'], 1);
  assert.ok(reflective.reasons.some((r) => r.code === 'evidence-conflict' && r.observed === 'optical'));
  assert.equal((await review(archive, report.id)).status, 'verified');
});

test('interpreting the renamed controller through the legacy literal vocabulary cannot publish an approval', async (t) => {
  const { archive, referenceVocab } = await setup(t);
  await assert.rejects(assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-rollout.elf',
    referenceVocab, candidateVocab: legacyVocab(),
  }), /missing probes/);
  assert.deepEqual(await archive.list(), []);
});

test('a later vocabulary registration never changes an already closed case during offline review', async (t) => {
  const { root, archive, registry, referenceVocab, candidateVocab } = await setup(t);
  const closed = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-rollout.elf',
    referenceVocab, candidateVocab,
  });
  const before = JSON.stringify(closed.report);
  const nextRaw = structuredClone(JSON.parse(await readFile(pv2VocabPath, 'utf8')));
  nextRaw.id = 'pv3-vocab-v3';
  nextRaw.events = Object.fromEntries(Object.entries(nextRaw.events).map(
    ([event, entry]) => [event, { symbol: entry.symbol.replace('_', '_v3_') }]));
  nextRaw.outputs = Object.fromEntries(Object.entries(nextRaw.outputs).map(
    ([station, label]) => [station, label + '-v3']));
  const nextPath = join(root, 'pv3.json');
  await writeFile(nextPath, JSON.stringify(normalizeVocab(nextRaw)));
  await registry.register(nextPath);
  assert.deepEqual((await registry.list()).map((e) => e.id).sort(),
    ['pv2-vocab-v2', 'pv3-vocab-v3'].sort());
  const replayed = await archive.read(closed.report.id);
  assert.equal(JSON.stringify(replayed), before);
  assert.equal(replayed.vocabs.candidate.id, 'pv2-vocab-v2');
  assert.equal((await review(archive, closed.report.id)).status, 'verified');
  assert.equal(replayed.summary.decision, 'approved');
});

test('the evidence key binds both vocabularies and a changed reference vocabulary blocks comparison', async (t) => {
  const { root, archive, registry, referenceVocab, candidateVocab } = await setup(t);
  const renamed = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-rollout.elf',
    referenceVocab, candidateVocab,
  });
  const baseline = await assess({
    archive, suitePath, referencePath, candidatePath: referencePath,
    referenceVocab, candidateVocab: legacyVocab(),
  });
  assert.notEqual(renamed.report.id, baseline.report.id);
  assert.equal((await archive.list()).length, 2);
  const secondRegistry = new VocabRegistry(join(root, 'vocabs-two'));
  await secondRegistry.register(pv2VocabPath);
  const reRole = await assess({
    archive, suitePath, referencePath: 'build/pv2-rollout.elf',
    candidatePath: 'build/pv2-rollout.elf',
    referenceVocab: candidateVocab, candidateVocab,
  });
  await assert.rejects(compareReports(archive, baseline.report.id, reRole.report.id), /differs/);
});

test('the read service projects vocabularies, findings, raw labels and real probe names', async (t) => {
  const { archive, referenceVocab, candidateVocab } = await setup(t);
  const { report } = await assess({
    archive, suitePath, referencePath, candidatePath: 'build/pv2-rollout.elf',
    referenceVocab, candidateVocab,
  });
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = 'http://127.0.0.1:' + server.address().port;
  const response = await fetch(url + '/reports/' + report.id);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.vocabs.reference.id, 'legacy-vocab-v1');
  assert.equal(body.vocabs.candidate.id, 'pv2-vocab-v2');
  assert.equal(body.summary.findings['name-only-change'], 5);
  const mixed = body.cases.find(({ id }) => id === 'mixed-stock');
  assert.equal(mixed.finding, 'name-only-change');
  assert.equal(mixed.candidate.observedRoute, 'mixed');
  assert.equal(mixed.candidate.outputLabel, 'optical');
  assert.ok(mixed.candidate.probeSymbols.includes('blend_feed'));
  assert.ok(mixed.labelRenames[0].candidate === 'optical');
  const verification = await fetch(url + '/reports/' + report.id + '/verify');
  assert.equal(verification.status, 200);
  assert.equal((await verification.json()).status, 'verified');
});

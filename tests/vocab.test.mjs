import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { inspectElf, loadElf } from '../src/elf/controller.mjs';
import { analyzeCycle } from '../src/trace/cycle.mjs';
import { compareCase } from '../src/release/decision.mjs';
import {
  canonicalEvents, legacyVocab, normalizeVocab, outputLabels, probeSymbols, vocabDigest,
} from '../src/contract/vocab.mjs';
import { VocabRegistry } from '../src/contract/vocab-registry.mjs';
import { decodeJson, readBounded } from '../src/contract/suite.mjs';

const pv2 = normalizeVocab(decodeJson(
  await readBounded('fixtures/vocab/pv2-vocab-v2.json', 64 * 1024), 'pv2'));
const legacy = legacyVocab();

async function directory(t) {
  const path = await mkdtemp(join(tmpdir(), 'sortline-vocab-test-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test('both approved vocabularies bind every canonical event and station exactly once', () => {
  for (const vocab of [legacy, pv2]) {
    assert.deepEqual(Object.keys(vocab.events).sort(), [...canonicalEvents].sort());
    assert.equal(probeSymbols(vocab).size, canonicalEvents.length);
    assert.equal(new Set(probeSymbols(vocab).keys()).size, canonicalEvents.length);
    assert.equal(new Set(probeSymbols(vocab).values()).size, canonicalEvents.length);
    assert.equal(outputLabels(vocab).size, 4);
    assert.equal(new Set(outputLabels(vocab).keys()).size, 4);
    assert.equal(new Set(outputLabels(vocab).values()).size, 4);
  }
  assert.notEqual(vocabDigest(legacy), vocabDigest(pv2));
});

test('a homograph label resolves to different physical stations under the two vocabularies', () => {
  assert.equal(outputLabels(legacy).get('optical'), 'optical');
  assert.equal(outputLabels(pv2).get('optical'), 'mixed');
  assert.equal(outputLabels(pv2).get('photovoltaic'), 'optical');
});

test('vocab validation rejects missing events, duplicate symbols and duplicate labels', async (t) => {
  const root = await directory(t);
  const bad = JSON.parse(await readFile('fixtures/vocab/pv2-vocab-v2.json', 'utf8'));
  const missing = structuredClone(bad);
  delete missing.events.commit;
  assert.throws(() => normalizeVocab(missing), /events must define exactly/);
  const duplicateSymbol = structuredClone(bad);
  duplicateSymbol.events.end.symbol = duplicateSymbol.events.begin.symbol;
  assert.throws(() => normalizeVocab(duplicateSymbol), /duplicate probe symbol/);
  const duplicateLabel = structuredClone(bad);
  duplicateLabel.outputs.optical = duplicateLabel.outputs.mixed;
  assert.throws(() => normalizeVocab(duplicateLabel), /duplicate output label/);
  const unknownField = structuredClone(bad);
  unknownField.version = 3;
  await writeFile(join(root, 'bad.json'), JSON.stringify(unknownField));
  assert.throws(() => normalizeVocab(unknownField), /unknown field/);
});

test('ELF inspection only succeeds with the vocabulary that names its real probes', async () => {
  const pv2Bytes = (await readBounded('build/pv2-rollout.elf', 8 * 1024 * 1024));
  const described = inspectElf(pv2Bytes, pv2);
  assert.equal(described.vocabDigest, vocabDigest(pv2));
  assert.deepEqual(described.probes.map((p) => p.event).sort(), [...canonicalEvents].sort());
  assert.ok(described.probes.some((p) => p.name === 'blend_feed' && p.event === 'mixed'));
  assert.throws(() => inspectElf(pv2Bytes, legacy), /missing probes/);
  const legacyBytes = (await readBounded('build/reference.elf', 8 * 1024 * 1024));
  assert.throws(() => inspectElf(legacyBytes, pv2), /missing probes/);
});

test('the registry resolves by id and digest but keeps the built-in legacy vocab always available', async (t) => {
  const root = await directory(t);
  const registry = new VocabRegistry(join(root, 'vocabs'));
  const file = join(root, 'pv2.json');
  await writeFile(file, JSON.stringify(pv2));
  const registered = await registry.register(file);
  assert.equal(registered.digest, vocabDigest(pv2));
  assert.deepEqual(await registry.resolve(registered.digest), pv2);
  assert.deepEqual(await registry.resolve('pv2-vocab-v2'), pv2);
  assert.deepEqual(await registry.resolve(undefined), legacy);
  assert.deepEqual(await registry.resolve(legacy.id), legacy);
  await assert.rejects(registry.resolve('not-registered'), /not registered/);
  const entries = await registry.list();
  assert.deepEqual(entries.map((e) => e.id), ['pv2-vocab-v2']);
});

test('a renamed, homograph-emitting controller is approved as a name-only change under pv2', async () => {
  const { description } = await loadElf('build/pv2-rollout.elf', pv2);
  const legacyDescription = (await loadElf('build/reference.elf', legacy)).description;
  const frame = (pc) =>
    'Trace 0: 0x7f7700012345 [0000000000000000/' + pc + '/1040c0b3/00000201] symbol\n';
  const byEvent = (desc) => new Map(desc.probes.map((p) => [p.event, p]));
  const capture = (desc, events, stdout) => ({
    stdout, exitCode: 0, signal: null, termination: 'complete',
    trace: Buffer.from(events.map((e) => frame(byEvent(desc).get(e).pc)).join('')),
  });
  const golden = ['begin', 'valid', 'mixed', 'commit', 'end'];
  const reference = analyzeCycle(legacyDescription,
    capture(legacyDescription, golden, 'mixed\n'), legacy);
  const candidate = analyzeCycle(description,
    capture(description, golden, 'optical\n'), pv2);
  assert.equal(reference.route, 'mixed');
  assert.equal(candidate.route, 'mixed');
  assert.equal(candidate.outputLabel, 'optical');
  const contract = {
    id: 'mixed-stock', expect: { route: 'mixed', phase: 'valid', requireSamePath: true },
  };
  const compared = compareCase(contract, reference, candidate);
  assert.equal(compared.decision, 'approved');
  assert.equal(compared.finding, 'name-only-change');
  assert.equal(compared.pathChanged, false);
  assert.deepEqual(compared.labelRenames, [{ station: 'mixed', reference: 'mixed', candidate: 'optical' }]);
  assert.equal(compared.symbolRenames.length, 5);
});

test('a route-output conflict under one vocabulary is marked as evidence-conflict, not a rename', async () => {
  const { description } = await loadElf('build/pv2-conflict.elf', pv2);
  const frame = (pc) =>
    'Trace 0: 0x7f7700012345 [0000000000000000/' + pc + '/1040c0b3/00000201] symbol\n';
  const byEvent = new Map(description.probes.map((p) => [p.event, p]));
  const events = ['begin', 'valid', 'optical', 'commit', 'end'];
  const capture = {
    stdout: 'optical\n', exitCode: 0, signal: null, termination: 'complete',
    trace: Buffer.from(events.map((e) => frame(byEvent.get(e).pc)).join('')),
  };
  const analysis = analyzeCycle(description, capture, pv2);
  assert.equal(analysis.route, 'optical');
  assert.equal(analysis.outputLabel, 'optical');
  assert.equal(analysis.output, 'mixed');
  assert.equal(analysis.state, 'insufficient');
  assert.equal(analysis.issueCounts['route-output-conflict'], 1);
  const contract = {
    id: 'reflective', expect: { route: 'optical', phase: 'valid', requireSamePath: true },
  };
  const compared = compareCase(contract, analysis, analysis);
  assert.equal(compared.finding, 'evidence-conflict');
  assert.equal(compared.decision, 'inconclusive');
  assert.ok(compared.reasons.some((r) => r.code === 'evidence-conflict'));
});

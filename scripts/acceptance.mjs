import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { performance } from 'node:perf_hooks';
import { Archive } from '../src/evidence/archive.mjs';
import { VocabRegistry } from '../src/contract/vocab-registry.mjs';
import { evidenceServer } from '../src/http/evidence.mjs';

const root = await mkdtemp(join(tmpdir(), 'sortline-acceptance-'));
const archive = new Archive(join(root, 'evidence'));
const registry = new VocabRegistry(join(root, 'vocabs'));
const maxMilliseconds = 30000;
const maxRssKiB = 256 * 1024;

function cli(args, expectedCode) {
  const result = spawnSync(process.execPath, ['src/cli.mjs', ...args], {
    encoding: 'utf8',
    timeout: maxMilliseconds,
    maxBuffer: 2 * 1024 * 1024,
    env: { ...process.env, SORTLINE_QEMU: process.env.SORTLINE_QEMU || '/usr/bin/qemu-x86_64' },
  });
  if (result.error) throw result.error;
  assert.equal(result.status, expectedCode, result.stderr || result.stdout);
  if (result.stdout.trim()) return JSON.parse(result.stdout);
  if (result.stderr.trim()) return JSON.parse(result.stderr.trim().split('\n').at(-1));
  return {};
}

function run(candidate, disposition, extra = []) {
  return cli([
    'assess', '--suite', 'fixtures/intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', archive.root, ...extra,
  ], disposition);
}

function runVocab(candidate, disposition) {
  return cli([
    'assess', '--suite', 'fixtures/intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/' + candidate + '.elf', '--store', join(root, 'pv2-evidence'),
    '--candidate-vocab', 'pv2-vocab-v2', '--vocab-registry', registry.root,
  ], disposition);
}

async function verifyEndpoints(blockedId) {
  const server = evidenceServer(archive);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  try {
    const response = await fetch(endpoint + '/reports/' + blockedId);
    assert.equal(response.status, 200);
    const report = await response.json();
    const changed = report.cases.find(({ id }) => id === 'reflective');
    assert.equal(changed.candidate.observedRoute, 'optical');
    assert.equal(changed.reference.observedRoute, 'optical');
    assert.ok(changed.candidate.buildPath.includes('uncertain'));
    assert.ok(changed.reference.buildPath.includes('valid'));
    assert.equal(report.summary.decision, 'blocked');
    const verification = await fetch(endpoint + '/reports/' + blockedId + '/verify');
    assert.equal(verification.status, 200);
    const decoded = await verification.json();
    assert.equal(decoded.traces.length, 10);
    assert.equal(decoded.controllers.length, 2);
    return { observedRoute: changed.candidate.observedRoute, pathChanged: changed.pathChanged };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

try {
  const started = performance.now();
  const signals = cli(['doctor'], 0);
  assert.equal(signals.node, '22.23.4');
  const clean = run('reference', 0);
  const blocked = run('rollout', 3);
  const interrupted = run('interrupted', 4);
  const bounded = run('rollout', 4, ['--trace-bytes', '128']);
  const repeated = run('rollout', 3);
  assert.equal(clean.counts.approved, 5);
  assert.deepEqual(blocked.affected, ['reflective']);
  assert.deepEqual(interrupted.affected, ['reflective']);
  assert.equal(bounded.counts.inconclusive, 5);
  assert.equal(repeated.outcome, 'reused');
  assert.equal(repeated.id, blocked.id);
  const stopped = await archive.read(interrupted.id);
  assert.equal(stopped.cases[1].candidate.capture.exitCode, 71);
  const clipped = await archive.read(bounded.id);
  assert.ok(clipped.cases.every(({ candidate }) => candidate.capture.traceBytes === 128));
  const endpoint = await verifyEndpoints(blocked.id);
  const delta = cli(['compare', '--before', blocked.id, '--after', clean.id, '--store', archive.root], 0);
  assert.equal(delta.counts.cleared, 1);

  const registered = cli(['vocab', 'register', '--file', 'fixtures/vocab/pv2-vocab-v2.json',
    '--registry', registry.root], 0);
  assert.equal(registered.id, 'pv2-vocab-v2');
  const literalGate = cli([
    'assess', '--suite', 'fixtures/intake.json', '--reference', 'build/reference.elf',
    '--candidate', 'build/pv2-rollout.elf', '--store', join(root, 'literal-evidence'),
  ], 2);
  assert.match(literalGate.message, /missing probes/);
  const renamed = runVocab('pv2-rollout', 0);
  assert.equal(renamed.decision, 'approved');
  assert.equal(renamed.findings['name-only-change'], 5);
  const misroute = runVocab('pv2-misroute', 3);
  assert.deepEqual(misroute.affected, ['mixed-stock']);
  assert.equal(misroute.findings['real-diversion'], 1);
  const conflict = runVocab('pv2-conflict', 4);
  assert.deepEqual(conflict.affected, ['reflective']);
  assert.equal(conflict.findings['evidence-conflict'], 1);
  const pv2Store = new Archive(join(root, 'pv2-evidence'));
  const closed = await pv2Store.read(renamed.id);
  const mixed = closed.cases.find(({ id }) => id === 'mixed-stock');
  assert.equal(mixed.candidate.analysis.route, 'mixed');
  assert.equal(mixed.candidate.analysis.outputLabel, 'optical');
  assert.deepEqual(mixed.candidate.analysis.cueSymbols,
    ['scan_cycle_open', 'scan_confirmed', 'blend_feed', 'route_locked', 'scan_cycle_close']);
  const nextVocab = JSON.parse(await readFile('fixtures/vocab/pv2-vocab-v2.json', 'utf8'));
  nextVocab.id = 'pv3-vocab-v3';
  const nextPath = join(root, 'pv3.json');
  await writeFile(nextPath, JSON.stringify(nextVocab));
  cli(['vocab', 'register', '--file', nextPath, '--registry', registry.root], 0);
  const replayed = await pv2Store.read(renamed.id);
  assert.equal(replayed.vocabs.candidate.id, 'pv2-vocab-v2');
  assert.equal(replayed.summary.decision, 'approved');
  const recheck = cli(['verify', '--id', renamed.id, '--store', join(root, 'pv2-evidence')], 0);
  assert.equal(recheck.status, 'verified');

  const observedMilliseconds = Math.round(performance.now() - started);
  const rssKiB = process.resourceUsage().maxRSS;
  assert.ok(observedMilliseconds < maxMilliseconds, 'acceptance scenarios exceeded time budget');
  assert.ok(rssKiB < maxRssKiB, 'review process exceeded RSS budget');
  console.log(JSON.stringify({
    toolchain: signals,
    baseline: clean.decision,
    sameOutputDifferentPath: endpoint,
    candidate: blocked.decision,
    earlyExit: interrupted.decision,
    truncated: bounded.decision,
    recovered: delta.counts.cleared,
    literalGateBlocked: /missing probes/.test(literalGate.message),
    renamedRollout: renamed.decision,
    renameFindings: renamed.findings,
    realDiversion: misroute.decision,
    evidenceConflict: conflict.decision,
    closedCaseStableAfterNewVocab: replayed.summary.decision === 'approved' &&
      replayed.vocabs.candidate.id === 'pv2-vocab-v2',
    comparisonId: blocked.id,
    elapsedMilliseconds: observedMilliseconds,
    reviewProcessPeakRssKiB: rssKiB,
  }));
} finally {
  await rm(root, { recursive: true, force: true });
}


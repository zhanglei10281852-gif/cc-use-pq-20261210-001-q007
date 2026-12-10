import { loadSuite, suiteDigest } from '../contract/suite.mjs';
import { legacyVocab } from '../contract/vocab.mjs';
import { loadElf } from '../elf/controller.mjs';
import { captureController, captureRecord, inspectEmulator, limits, withControllers } from '../capture/qemu.mjs';
import { analyzeCycle } from '../trace/cycle.mjs';
import { compareCase, evidenceKey, makeReport } from './decision.mjs';

function abortIfRequested(signal) {
  if (signal?.aborted) throw signal.reason ?? new Error('assessment cancelled');
}

async function prepareAssessment(request) {
  const referenceVocab = request.referenceVocab ?? legacyVocab();
  const candidateVocab = request.candidateVocab ?? legacyVocab();
  const [suite, reference, candidate, emulator] = await Promise.all([
    loadSuite(request.suitePath),
    loadElf(request.referencePath, referenceVocab),
    loadElf(request.candidatePath, candidateVocab),
    inspectEmulator(),
  ]);
  abortIfRequested(request.signal);
  const identity = {
    suiteHash: suiteDigest(suite),
    reference: reference.description,
    candidate: candidate.description,
    emulator,
    limits: limits(request.limits),
  };
  return {
    plan: {
      id: evidenceKey({ ...identity, referenceVocab, candidateVocab }),
      suite, ...identity, referenceVocab, candidateVocab,
    },
    binaries: { reference: reference.bytes, candidate: candidate.bytes },
  };
}

async function captureSide(context, role, item, index) {
  abortIfRequested(context.signal);
  const captured = await captureController(context.paths[role], item.reading, {
    cwd: context.cwd,
    limits: context.plan.limits,
    signal: context.signal,
  });
  abortIfRequested(context.signal);
  const vocab = role === 'reference' ? context.plan.referenceVocab : context.plan.candidateVocab;
  const analysis = analyzeCycle(context.plan[role], captured, vocab);
  const traceFile = await context.publication.trace(index, role, captured.trace);
  return {
    traceFile,
    capture: captureRecord(captured, context.plan.emulator),
    analysis,
  };
}

async function assessCases(context) {
  const results = [];
  for (const [index, item] of context.plan.suite.cases.entries()) {
    const reference = await captureSide(context, 'reference', item, index);
    const candidate = await captureSide(context, 'candidate', item, index);
    const compared = compareCase(item, reference.analysis, candidate.analysis, {
      reference: context.plan.referenceVocab,
      candidate: context.plan.candidateVocab,
    });
    results.push({ ...compared, reference, candidate });
  }
  return results;
}

export async function assess(request) {
  const { plan, binaries } = await prepareAssessment(request);
  const existing = await request.archive.existing(plan.id);
  if (existing) return { outcome: 'reused', report: existing.report };
  const publication = await request.archive.begin(plan.id);
  try {
    await publication.controller('reference', binaries.reference);
    await publication.controller('candidate', binaries.candidate);
    const cases = await withControllers(binaries, (paths, cwd) => assessCases({
      plan, publication, paths, cwd, signal: request.signal,
    }));
    abortIfRequested(request.signal);
    return await publication.commit(makeReport(plan, cases, new Date().toISOString()));
  } finally {
    await publication.discard();
  }
}


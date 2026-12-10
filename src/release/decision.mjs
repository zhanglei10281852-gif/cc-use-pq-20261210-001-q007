import { sha256 } from '../contract/suite.mjs';
import { legacyVocab, vocabDigest } from '../contract/vocab.mjs';

export const decisionSchema = 2;
const severity = Object.freeze(['approved', 'inconclusive', 'blocked']);

function note(side, code, expected = null, observed = null) {
  return { side, code, expected, observed };
}

function sideCriteria(side, trace, contract) {
  if (trace.state !== 'verified') {
    return { verified: false, mismatches: [], reasons: [
      note(side, 'unverified-observation', 'verified cycle', trace.issueCounts),
    ] };
  }
  const mismatches = [];
  if (trace.phase !== contract.phase) {
    mismatches.push(note(side, 'phase', contract.phase, trace.phase));
  }
  if (trace.route !== contract.route) {
    mismatches.push(note(side, 'route', contract.route, trace.route));
  }
  return { verified: true, mismatches, reasons: [] };
}

function conflictNotes(side, trace) {
  if (!Object.hasOwn(trace.issueCounts ?? {}, 'route-output-conflict')) return [];
  return [note(side, 'evidence-conflict', trace.route, trace.outputLabel)];
}

function symbolRenames(reference, candidate, pathChanged) {
  if (reference.state !== 'verified' || candidate.state !== 'verified' || pathChanged !== false) return [];
  const changes = [];
  for (const [index, event] of reference.path.entries()) {
    const before = reference.cueSymbols[index];
    const after = candidate.cueSymbols[index];
    if (before !== after) changes.push({ event, reference: before, candidate: after });
  }
  return changes;
}

function labelRenames(reference, candidate) {
  if (reference.state !== 'verified' || candidate.state !== 'verified') return [];
  if (reference.output === null || candidate.output === null || reference.route !== candidate.route) return [];
  if (reference.outputLabel === candidate.outputLabel) return [];
  return [{
    station: reference.route,
    reference: reference.outputLabel,
    candidate: candidate.outputLabel,
  }];
}

function classifyFinding(decision, reasons, renames) {
  if (reasons.some(({ code }) => code === 'evidence-conflict')) return 'evidence-conflict';
  if (decision === 'inconclusive') return 'insufficient';
  if (decision === 'blocked') return 'real-diversion';
  if (renames.symbolRenames.length > 0 || renames.labelRenames.length > 0) return 'name-only-change';
  return 'unchanged';
}

export function compareCase(casePlan, reference, candidate, vocabularies = null) {
  void vocabularies;
  const contract = casePlan.expect;
  const control = sideCriteria('reference', reference, contract);
  const rollout = sideCriteria('candidate', candidate, contract);
  const reasons = [
    ...control.reasons, ...control.mismatches,
    ...rollout.reasons, ...rollout.mismatches,
    ...conflictNotes('reference', reference),
    ...conflictNotes('candidate', candidate),
  ];
  let pathChanged = null;
  if (control.verified && rollout.verified) {
    pathChanged = reference.path.length !== candidate.path.length ||
      reference.path.some((event, index) => event !== candidate.path[index]);
    if (pathChanged && contract.requireSamePath) {
      reasons.push(note('comparison', 'path-changed', reference.path, candidate.path));
    }
  }

  let decision = 'approved';
  if (rollout.mismatches.length > 0 || (control.mismatches.length === 0 && pathChanged && contract.requireSamePath)) {
    decision = 'blocked';
  } else if (!control.verified || !rollout.verified || control.mismatches.length > 0) {
    decision = 'inconclusive';
  }
  const renames = {
    symbolRenames: symbolRenames(reference, candidate, pathChanged),
    labelRenames: labelRenames(reference, candidate),
  };
  const finding = classifyFinding(decision, reasons, renames);
  return { id: casePlan.id, decision, finding, pathChanged, reasons, ...renames };
}

export function summarizeCases(comparisons) {
  if (comparisons.length === 0) throw new Error('cannot summarize an empty suite');
  const counts = { approved: 0, inconclusive: 0, blocked: 0 };
  const findings = {
    'unchanged': 0,
    'name-only-change': 0,
    'real-diversion': 0,
    insufficient: 0,
    'evidence-conflict': 0,
  };
  const affected = [];
  const observedRoutes = new Map();
  for (const item of comparisons) {
    if (!Object.hasOwn(counts, item.decision)) throw new Error('unknown decision ' + item.decision);
    counts[item.decision] += 1;
    findings[item.finding] += 1;
    if (item.decision !== 'approved') affected.push(item.id);
    if (item.candidate.analysis.state === 'verified') {
      const route = item.candidate.analysis.route;
      observedRoutes.set(route, (observedRoutes.get(route) ?? 0) + 1);
    }
  }
  return {
    decision: [...severity].reverse().find((value) => counts[value] > 0),
    total: comparisons.length,
    counts,
    findings,
    affected,
    observedRoutes: Object.fromEntries([...observedRoutes].sort(([a], [b]) => a.localeCompare(b))),
  };
}

export function evidenceKey({
  suiteHash, reference, candidate, emulator, limits,
  referenceVocab = legacyVocab(), candidateVocab = legacyVocab(),
}) {
  const identity = {
    decisionSchema,
    suiteHash,
    reference: reference.sha256,
    candidate: candidate.sha256,
    emulator,
    limits,
    referenceVocabDigest: vocabDigest(referenceVocab),
    candidateVocabDigest: vocabDigest(candidateVocab),
  };
  return sha256(JSON.stringify(identity));
}

export function makeReport(plan, cases, createdAt) {
  const summary = summarizeCases(cases);
  const referenceVocab = plan.referenceVocab ?? legacyVocab();
  const candidateVocab = plan.candidateVocab ?? legacyVocab();
  const withDigest = (vocab) => ({ ...vocab, digest: vocabDigest(vocab) });
  return {
    schema: decisionSchema,
    id: plan.id,
    createdAt,
    suite: plan.suite,
    suiteHash: plan.suiteHash,
    emulator: plan.emulator,
    limits: plan.limits,
    vocabs: {
      reference: withDigest(referenceVocab),
      candidate: withDigest(candidateVocab),
    },
    controllers: { reference: plan.reference, candidate: plan.candidate },
    summary,
    cases,
  };
}

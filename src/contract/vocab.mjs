import { createHash } from 'node:crypto';
import { fields, identifier, InputError, object, sha256, stations } from './suite.mjs';

export const vocabSchema = 1;
export const structuralEvents = Object.freeze(['begin', 'commit', 'end']);
export const phaseEvents = Object.freeze(['valid', 'uncertain']);
export const stationEvents = Object.freeze([...stations]);
export const canonicalEvents = Object.freeze([
  'begin', 'valid', 'uncertain', 'battery', 'optical', 'mixed', 'review', 'commit', 'end',
]);
const symbolPattern = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const maxLabelLength = 64;
const maxVocabBytes = 64 * 1024;

const legacyTable = Object.freeze({
  begin: 'cycle_begin',
  valid: 'valid_scan',
  uncertain: 'uncertain_scan',
  battery: 'battery_lane',
  optical: 'optical_lane',
  mixed: 'mixed_lane',
  review: 'review_lane',
  commit: 'route_commit',
  end: 'cycle_end',
});
const legacyOutputs = Object.freeze({
  battery: 'battery',
  optical: 'optical',
  mixed: 'mixed',
  review: 'review',
});

function requireVocab(condition, at, reason) {
  if (!condition) throw new InputError(at, reason);
}

function normalizeEvents(raw, at) {
  object(raw, at);
  const keys = Object.keys(raw);
  requireVocab(keys.length === canonicalEvents.length &&
    canonicalEvents.every((name) => keys.includes(name)), at,
    'events must define exactly: ' + canonicalEvents.join(', '));
  const usedSymbols = new Set();
  const events = {};
  for (const event of canonicalEvents) {
    const entry = raw[event];
    const entryAt = at + '.' + event;
    fields(entry, ['symbol'], ['symbol'], entryAt);
    requireVocab(typeof entry.symbol === 'string' && symbolPattern.test(entry.symbol),
      entryAt + '.symbol', 'expected a C identifier of at most 128 characters');
    requireVocab(!usedSymbols.has(entry.symbol), entryAt + '.symbol',
      'duplicate probe symbol: ' + entry.symbol);
    usedSymbols.add(entry.symbol);
    events[event] = { symbol: entry.symbol };
  }
  return events;
}

function normalizeOutputs(raw, at) {
  object(raw, at);
  const keys = Object.keys(raw);
  requireVocab(keys.length === stations.length &&
    stations.every((name) => keys.includes(name)), at,
    'outputs must define exactly: ' + stations.join(', '));
  const usedLabels = new Set();
  const outputs = {};
  for (const station of stations) {
    const label = raw[station];
    const labelAt = at + '.' + station;
    requireVocab(typeof label === 'string' && label.length > 0 && label.length <= maxLabelLength,
      labelAt, 'expected a non-empty label of at most ' + maxLabelLength + ' characters');
    requireVocab(!/[\r\n]/.test(label), labelAt, 'labels must be single-line strings');
    requireVocab(!usedLabels.has(label), labelAt, 'duplicate output label: ' + label);
    usedLabels.add(label);
    outputs[station] = label;
  }
  return outputs;
}

export function normalizeVocab(raw) {
  const names = ['schema', 'id', 'events', 'outputs'];
  fields(raw, names, names, 'vocab');
  requireVocab(raw.schema === vocabSchema, 'vocab.schema', 'expected schema ' + vocabSchema);
  const id = identifier(raw.id, 'vocab.id');
  return {
    schema: vocabSchema,
    id,
    events: normalizeEvents(raw.events, 'vocab.events'),
    outputs: normalizeOutputs(raw.outputs, 'vocab.outputs'),
  };
}

export function storedVocab(raw) {
  const providedDigest = Object.hasOwn(raw, 'digest') ? raw.digest : null;
  if (providedDigest !== null) {
    requireVocab(typeof providedDigest === 'string' && /^[0-9a-f]{64}$/.test(providedDigest),
      'vocab.digest', 'expected a sha256 digest');
  }
  const vocab = normalizeVocab({
    schema: raw.schema, id: raw.id, events: raw.events, outputs: raw.outputs,
  });
  if (providedDigest !== null) {
    requireVocab(providedDigest === vocabDigest(vocab), 'vocab.digest', 'vocab digest mismatch');
    return { ...vocab, digest: providedDigest };
  }
  return vocab;
}

export function vocabDigest(vocab) {
  const canonical = normalizeVocab({
    schema: vocab.schema, id: vocab.id, events: vocab.events, outputs: vocab.outputs,
  });
  return sha256(Buffer.from(JSON.stringify(canonical)));
}

let cachedLegacy = null;
export function legacyVocab() {
  if (!cachedLegacy) {
    const events = {};
    for (const event of canonicalEvents) events[event] = { symbol: legacyTable[event] };
    const outputs = {};
    for (const station of stations) outputs[station] = legacyOutputs[station];
    cachedLegacy = Object.freeze(normalizeVocab({
      schema: vocabSchema, id: 'legacy-vocab-v1', events, outputs,
    }));
  }
  return cachedLegacy;
}

export function legacyVocabDigest() {
  return vocabDigest(legacyVocab());
}

export function probeSymbols(vocab) {
  const map = new Map();
  for (const event of canonicalEvents) {
    map.set(vocab.events[event].symbol, event);
  }
  return map;
}

export function outputLabels(vocab) {
  const map = new Map();
  for (const station of stations) map.set(vocab.outputs[station], station);
  return map;
}

export function describeVocab(vocab) {
  return { id: vocab.id, digest: vocabDigest(vocab) };
}

export function hashVocabDocument(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export { maxVocabBytes };

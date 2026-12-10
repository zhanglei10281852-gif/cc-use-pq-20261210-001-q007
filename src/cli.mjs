import { parseArgs } from 'node:util';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { Archive } from './evidence/archive.mjs';
import { assess } from './release/assess.mjs';
import { excerpt } from './evidence/excerpt.mjs';
import { review } from './evidence/review.mjs';
import { compareReports } from './release/history.mjs';
import { operatorNote } from './evidence/operator-note.mjs';
import { evidenceServer } from './http/evidence.mjs';
import { inspectEmulator } from './capture/qemu.mjs';
import { loadElf } from './elf/controller.mjs';
import { InputError, integer, readBounded, decodeJson } from './contract/suite.mjs';
import { VocabRegistry } from './contract/vocab-registry.mjs';
import { describeVocab, legacyVocab, maxVocabBytes, normalizeVocab } from './contract/vocab.mjs';

const common = { store: { type: 'string', default: 'evidence-store' } };
const strings = (names) => Object.fromEntries(names.map((name) => [name, { type: 'string' }]));
const options = {
  assess: {
    ...common,
    ...strings(['suite', 'reference', 'candidate', 'deadline-ms', 'trace-bytes',
      'reference-vocab', 'candidate-vocab', 'vocab-registry']),
  },
  list: { ...common, ...strings(['limit']) },
  compare: { ...common, ...strings(['before', 'after']) },
  excerpt: { ...common, ...strings(['id', 'case', 'role', 'event', 'radius']) },
  note: { ...common, ...strings(['id']) },
  show: { ...common, ...strings(['id']) },
  verify: { ...common, ...strings(['id']) },
  inspect: { ...strings(['elf', 'vocab', 'vocab-registry']) },
  vocab: { ...strings(['registry', 'file', 'vocab-registry']) },
  serve: { ...common, ...strings(['port']) },
  doctor: {},
};

function required(flags, name) {
  const value = flags[name];
  if (!value?.trim()) throw new InputError('--' + name, 'value is required');
  return value;
}

function number(flags, name, fallback, minimum, maximum) {
  const value = flags[name];
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value)) throw new InputError('--' + name, 'expected an integer');
  return integer(Number(value), minimum, maximum, '--' + name);
}

function print(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

function help() {
  process.stdout.write([
    'Sortline Evidence',
    '  assess --suite FILE --reference ELF --candidate ELF [--store DIR]',
    '         [--reference-vocab ID|DIGEST] [--candidate-vocab ID|DIGEST] [--vocab-registry DIR]',
    '  list [--limit N] [--store DIR]',
    '  compare --before DIGEST --after DIGEST [--store DIR]',
    '  excerpt --id DIGEST --case NAME --role SIDE [--event NAME] [--radius N]',
    '  note --id DIGEST [--store DIR]',
    '  show --id DIGEST [--store DIR]',
    '  verify --id DIGEST [--store DIR]',
    '  inspect --elf FILE [--vocab ID|DIGEST] [--vocab-registry DIR]',
    '  vocab register --file VOCAB.json [--registry DIR]',
    '  vocab list [--registry DIR]',
    '  serve [--port N] [--store DIR]',
    '  doctor',
    '',
  ].join('\n'));
}

function registryPath(flags, archive) {
  const explicit = flags.registry?.trim() || flags['vocab-registry']?.trim();
  return explicit || (archive ? archive.root + '-vocabs' : 'evidence-store-vocabs');
}

async function resolveVocab(registry, specifier) {
  if (!specifier?.trim()) return legacyVocab();
  try {
    return await registry.resolve(specifier.trim());
  } catch (error) {
    throw new InputError('vocab', error.message);
  }
}

async function vocabCommand(flags, archive) {
  const registry = new VocabRegistry(registryPath(flags, archive));
  const action = flags._?.[0];
  if (action === 'register') {
    const file = required(flags, 'file');
    const vocab = normalizeVocab(decodeJson(await readBounded(file, maxVocabBytes), 'vocab'));
    const result = await registry.register(file);
    print({ action: 'registered', ...result, ...describeVocab(vocab) });
    return 0;
  }
  if (action === 'list') {
    print({ registry: registry.root, legacy: describeVocab(legacyVocab()), entries: await registry.list() });
    return 0;
  }
  throw new InputError('vocab', "expected 'register --file' or 'list'");
}

async function serve(flags, archive, signal) {
  const server = evidenceServer(archive);
  const port = number(flags, 'port', 8080, 0, 65535);
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  print({ listening: 'http://127.0.0.1:' + server.address().port, store: archive.root });
  const closed = once(server, 'close');
  const stop = () => server.close();
  if (signal.aborted) stop();
  else signal.addEventListener('abort', stop, { once: true });
  try {
    await closed;
  } finally {
    signal.removeEventListener('abort', stop);
  }
}

export async function main(args, signal) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === 'help') {
    help();
    return 0;
  }
  if (!Object.hasOwn(options, command)) throw new InputError('command', 'unknown operation ' + command);
  const { values, positionals } = parseArgs({
    args: rest, options: options[command], allowPositionals: command === 'vocab',
  });
  const archive = Object.hasOwn(values, 'store') ? new Archive(values.store) : null;
  if (command === 'vocab') {
    values._ = positionals;
    return vocabCommand(values, archive);
  }
  if (command === 'serve') {
    await serve(values, archive, signal);
    return 0;
  }
  if (command === 'doctor') {
    print({ node: process.versions.node, qemu: await inspectEmulator() });
    return 0;
  }
  if (command === 'inspect') {
    const registry = new VocabRegistry(registryPath(values, archive));
    const vocab = await resolveVocab(registry, values.vocab);
    print((await loadElf(required(values, 'elf'), vocab)).description);
    return 0;
  }
  if (command === 'list') {
    print({ reports: await archive.list({ limit: number(values, 'limit', 25, 1, 100) }) });
    return 0;
  }
  if (command === 'compare') {
    print(await compareReports(archive, required(values, 'before'), required(values, 'after')));
    return 0;
  }
  if (command === 'excerpt') {
    print(await excerpt(archive, required(values, 'id'), {
      caseId: required(values, 'case'),
      role: required(values, 'role'),
      event: values.event ?? null,
      radius: number(values, 'radius', 3, 0, 20),
    }));
    return 0;
  }
  if (command === 'note') {
    process.stdout.write(await operatorNote(archive, required(values, 'id')));
    return 0;
  }
  if (command === 'show' || command === 'verify') {
    const id = required(values, 'id');
    print(command === 'show' ? await archive.read(id) : await review(archive, id));
    return 0;
  }
  const vocabRegistry = new VocabRegistry(registryPath(values, archive));
  const referenceVocab = await resolveVocab(vocabRegistry, values['reference-vocab']);
  const candidateVocab = await resolveVocab(vocabRegistry, values['candidate-vocab']);
  const result = await assess({
    archive, signal,
    suitePath: required(values, 'suite'),
    referencePath: required(values, 'reference'),
    candidatePath: required(values, 'candidate'),
    referenceVocab,
    candidateVocab,
    limits: {
      milliseconds: number(values, 'deadline-ms', undefined, 1, 15000),
      traceBytes: number(values, 'trace-bytes', undefined, 64, 8 * 1024 * 1024),
    },
  });
  const { id, summary } = result.report;
  print({ id, outcome: result.outcome, ...summary });
  return { approved: 0, blocked: 3, inconclusive: 4 }[summary.decision];
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const controller = new AbortController();
  const onSignal = () => controller.abort(new Error('stopped'));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  try {
    process.exitCode = await main(process.argv.slice(2), controller.signal);
  } catch (error) {
    process.stderr.write(JSON.stringify({ error: error.name, message: error.message }) + '\n');
    process.exitCode = controller.signal.aborted ? 130 : 2;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
  }
}


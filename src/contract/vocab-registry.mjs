import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve, basename } from 'node:path';
import { decodeJson, readBounded } from './suite.mjs';
import { hashVocabDocument, legacyVocab, maxVocabBytes, normalizeVocab, vocabDigest } from './vocab.mjs';

const digestPattern = /^[0-9a-f]{64}$/;

export class VocabRegistry {
  constructor(path) {
    this.root = resolve(path);
  }

  legacy() {
    return legacyVocab();
  }

  async register(filePath) {
    const bytes = await readBounded(filePath, maxVocabBytes);
    const vocab = normalizeVocab(decodeJson(bytes, 'vocab'));
    const digest = vocabDigest(vocab);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const stored = {
      vocab,
      digest,
      source: basename(filePath),
      sourceSha256: hashVocabDocument(bytes),
      registeredAt: new Date().toISOString(),
    };
    await writeFile(join(this.root, digest + '.json'), JSON.stringify(stored, null, 2) + '\n',
      { flag: 'w', mode: 0o600 });
    return { id: vocab.id, digest };
  }

  async readEntry(digest) {
    if (!digestPattern.test(digest)) throw new Error('invalid vocab digest: ' + digest);
    const stored = decodeJson(await readBounded(join(this.root, digest + '.json'), maxVocabBytes), 'vocab entry');
    const vocab = normalizeVocab(stored.vocab);
    if (vocabDigest(vocab) !== digest) throw new Error('vocab entry digest mismatch: ' + digest);
    return { ...stored, vocab, digest };
  }

  async list() {
    let entries = [];
    try {
      entries = await readdir(this.root);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const result = [];
    for (const name of entries) {
      if (!digestPattern.test(name.replace(/\.json$/, '')) || !name.endsWith('.json')) continue;
      const stored = JSON.parse(await readFile(join(this.root, name), 'utf8'));
      result.push({
        id: stored.vocab.id,
        digest: stored.digest,
        source: stored.source,
        registeredAt: stored.registeredAt,
      });
    }
    return result.sort((a, b) => a.registeredAt.localeCompare(b.registeredAt));
  }

  async resolve(specifier) {
    const legacy = legacyVocab();
    if (specifier === undefined || specifier === null ||
      specifier === legacy.id || specifier === vocabDigest(legacy)) {
      return legacy;
    }
    if (digestPattern.test(specifier)) {
      const entry = await this.readEntry(specifier);
      return entry.vocab;
    }
    const entries = await this.list();
    const match = entries.filter((entry) => entry.id === specifier);
    if (match.length === 0) throw new Error('vocab id not registered: ' + specifier);
    if (match.length > 1) {
      throw new Error('vocab id ' + specifier + ' is ambiguous; pass its digest');
    }
    return (await this.readEntry(match[0].digest)).vocab;
  }
}

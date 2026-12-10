import { mkdir, readdir } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
export const artifacts = ['reference', 'rollout', 'interrupted'];
const pv2Artifacts = [
  ['pv2-rollout', 0],
  ['pv2-misroute', 1],
  ['pv2-conflict', 2],
];

function execute(program, args) {
  const run = spawnSync(program, args, { cwd: root, stdio: 'inherit', timeout: 20000 });
  if (run.error) throw run.error;
  if (run.status !== 0) throw new Error(program + ' failed: ' + run.status);
}

async function checkTree(path) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await checkTree(child);
    else if (child.endsWith('.mjs')) execute(process.execPath, ['--check', child]);
  }
}

await mkdir(join(root, 'build'), { recursive: true });
for (const [variant, name] of artifacts.entries()) {
  execute('/usr/bin/gcc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-static', '-fno-pie',
    '-no-pie', '-Wl,--build-id=sha1', '-DFIRMWARE=' + variant,
    'fixtures/controller.c', '-o', 'build/' + name + '.elf',
  ]);
}
for (const [name, variant] of pv2Artifacts) {
  execute('/usr/bin/gcc', [
    '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-static', '-fno-pie',
    '-no-pie', '-Wl,--build-id=sha1', '-DPV2_FIRMWARE=' + variant,
    'fixtures/controller-pv2.c', '-o', 'build/' + name + '.elf',
  ]);
}
await checkTree(join(root, 'src'));
await checkTree(join(root, 'scripts'));
console.log('Built and checked ' + (artifacts.length + pv2Artifacts.length) + ' controller programs.');


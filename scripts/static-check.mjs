import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(fileURLToPath(import.meta.url), '../..');
const checked = [];

function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(target);
    else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
      checked.push(target);
    }
  }
}

walk(path.join(root, 'src'));
walk(path.join(root, 'test'));
walk(path.join(root, 'scripts'));
checked.push(path.join(root, 'index.js'));

for (const file of checked) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
}

const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
if (Object.keys(packageJson.dependencies ?? {}).length !== 0) {
  throw new Error('package.json must not declare dependencies');
}
if (packageJson.dsh?.bundle?.patch !== './cordis.patch.yml') {
  throw new Error('package.json must declare the bundle patch');
}

const patch = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8');
if (!/enabled:\s*false/.test(patch)) {
  throw new Error('cordis.patch.yml must keep the plugin disabled by default');
}

const { READ_ONLY_SUBCOMMANDS } = await import('../src/git-commands.js');
const forbidden = new Set([
  'add',
  'commit',
  'push',
  'reset',
  'clean',
  'checkout',
  'switch',
  'fetch',
  'pull',
  'stash',
  'merge',
  'rebase',
  'tag',
  'gc',
  'prune',
  'submodule',
]);
for (const command of READ_ONLY_SUBCOMMANDS) {
  if (forbidden.has(command)) throw new Error(`forbidden Git subcommand: ${command}`);
}

const sourceDir = path.join(root, 'src');
for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
  const text = fs.readFileSync(path.join(sourceDir, entry.name), 'utf8');
  for (const pattern of [/shell\s*:\s*true/, /\bexecSync\b/, /\bspawnSync\b/, /\bexecFileSync\b/, /\bchild_process\.exec\b/]) {
    if (pattern.test(text)) throw new Error(`unsafe process pattern in ${entry.name}: ${pattern}`);
  }
}

console.log(`STATIC_CHECK_OK files=${checked.length} readOnlySubcommands=${READ_ONLY_SUBCOMMANDS.length}`);

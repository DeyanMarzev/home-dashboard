// Refuses commits and pushes that contain this machine's real secrets (the repo is public).
// Run by the hooks in scripts/git-hooks; switch them on once per clone:
//   git config core.hooksPath scripts/git-hooks
//
// It reads the real values from the git-ignored secrets.h and .env files and looks for them in
// the raw bytes of every new file, so compiled firmware (which embeds them) is caught too.
// Values are never printed.
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const git = (args, input) =>
  execFileSync('git', ['-c', 'core.quotepath=off', ...args], {
    input,
    maxBuffer: 1024 ** 3,
    stdio: ['pipe', 'pipe', 'inherit'],
  });
const lines = (buffer) => buffer.toString('utf8').split('\n').filter(Boolean);

const root = git(['rev-parse', '--show-toplevel']).toString().trim();
process.chdir(root);

/** Files that never belong in the repo, whatever they contain. */
const FORBIDDEN = /(^|\/)(secrets\.h|\.env)$|^firmware\/.*\/build\/|\.(bin|elf|uf2|hex)$/;
/** Shorter values would match by accident. */
const MIN_LENGTH = 5;

function defines(file) {
  const found = [...readFileSync(file, 'utf8').matchAll(/^\s*#define\s+(\w+)\s+"(.*)"/gm)];
  return new Map(found.map(([, name, value]) => [name, value]));
}
function envVars(file) {
  const found = [...readFileSync(file, 'utf8').matchAll(/^\s*(\w+)=(.*)$/gm)];
  return new Map(
    found.map(([, name, raw]) => {
      const quoted = raw.trim().match(/^(["'])(.*?)\1/);
      return [name, quoted ? quoted[2] : raw.replace(/\s+#.*$/, '').trim()];
    }),
  );
}

/** Real values to look for: secret-looking settings that differ from the example file's. */
function secrets() {
  const pairs = [['.env', '.env.example', envVars]];
  for (const entry of readdirSync('firmware', { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dir = join('firmware', entry.name);
    pairs.push([join(dir, 'secrets.h'), join(dir, 'secrets.example.h'), defines]);
  }
  const result = [];
  for (const [file, example, read] of pairs) {
    if (!existsSync(file)) continue;
    const examples = existsSync(example) ? read(example) : new Map();
    for (const [name, value] of read(file)) {
      if (!/PASSWORD|SECRET|TOKEN|KEY|SSID|CHAT_ID|PASS$/.test(name)) continue;
      if (value.length < MIN_LENGTH || value === examples.get(name)) continue;
      result.push({ name: `${name} (from ${file})`, bytes: Buffer.from(value) });
    }
  }
  return result;
}

/** [blob id, path] of everything staged. */
function staged() {
  return lines(git(['diff', '--cached', '--raw', '--no-abbrev', '--no-renames', '--diff-filter=d']))
    .map((line) => line.match(/^:\d+ \d+ \w+ (\w+) \w+\t(.*)$/))
    .map(([, id, path]) => [id, path]);
}

/** [blob id, path] of everything in the commits about to be pushed, deleted later or not. */
function outgoing() {
  const tips = lines(readFileSync(0))
    .map((line) => line.split(' ')[1])
    .filter((id) => id && !/^0+$/.test(id));
  if (tips.length === 0) return [];
  return lines(git(['rev-list', '--objects', ...tips, '--not', '--remotes']))
    .map((line) => [line.slice(0, line.indexOf(' ')), line.slice(line.indexOf(' ') + 1)])
    .filter(([id, path]) => id && path && git(['cat-file', '-t', id]).toString().trim() === 'blob');
}

const files = process.argv[2] === 'push' ? outgoing() : staged();
const values = secrets();
const problems = [];
for (const [id, path] of files) {
  if (FORBIDDEN.test(path)) problems.push(`${path}: this kind of file must not be committed`);
  const content = git(['cat-file', 'blob', id]);
  for (const { name, bytes } of values) {
    if (content.includes(bytes)) problems.push(`${path}: contains ${name}`);
  }
}
if (problems.length > 0) {
  console.error(`\nBlocked: secrets must not reach the public repo.\n  ${problems.join('\n  ')}\n`);
  process.exit(1);
}

// Build templates/tribunl-verdict/template.yml from
// scripts/template-head.yml + src/tribunl-gitlab.js (embedded verbatim
// in a heredoc, indented to the YAML block scalar). Run with --check
// to verify the committed template has not drifted from src/.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const headPath = join(root, 'scripts', 'template-head.yml');
const srcPath = join(root, 'src', 'tribunl-gitlab.js');
const outPath = join(root, 'templates', 'tribunl-verdict', 'template.yml');
const PLACEHOLDER = '      # __TRIBUNL_EMBEDDED_SCRIPT__';
const INDENT = '      ';

export function buildTemplate() {
  const head = readFileSync(headPath, 'utf8');
  const src = readFileSync(srcPath, 'utf8').replace(/\n$/, '');
  if (src.split('\n').some((line) => line.trim() === 'TRIBUNL_SCRIPT_EOF')) {
    throw new Error('src contains the heredoc delimiter line; rename it');
  }
  if (!head.includes(PLACEHOLDER)) {
    throw new Error(`placeholder not found in ${headPath}`);
  }
  const embedded = src
    .split('\n')
    .map((line) => (line === '' ? '' : INDENT + line))
    .join('\n');
  return head.replace(PLACEHOLDER, embedded);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const built = buildTemplate();
  if (process.argv.includes('--check')) {
    const current = readFileSync(outPath, 'utf8');
    if (current !== built) {
      console.error(
        'template.yml has drifted from src/tribunl-gitlab.js. ' +
          'Run: node scripts/build-template.mjs'
      );
      process.exit(1);
    }
    console.log('template.yml matches src/tribunl-gitlab.js');
  } else {
    writeFileSync(outPath, built);
    console.log(`wrote ${outPath} (${built.length} bytes)`);
  }
}

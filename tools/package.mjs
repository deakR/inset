/**
 * Builds the two zips the stores want:
 *
 *   node tools/package.mjs
 *
 *   release/inset-<version>.zip         upload to Edge Add-ons / AMO
 *   release/inset-<version>-source.zip  what AMO asks for when the
 *                                                   submitted code is bundled
 *
 * `build/` is the store flavour of the extension (no source maps, no fixture
 * hosts). The extension zip has `manifest.json` as a root entry. The source
 * zip is the readable project, for the source-code step only.
 */
import { execFileSync } from 'node:child_process';
import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const buildDir = path.join(root, 'build');
const sourceDir = path.join(root, 'build-source');
const releaseDir = path.join(root, 'release');

const manifest = JSON.parse(await readFile(path.join(root, 'src/manifest.json'), 'utf8'));
const base = `${manifest.name
  .toLowerCase()
  .replace(/[^a-z0-9]+/g, '-')
  .replace(/^-|-$/g, '')}-${manifest.version}`;

/** Repo files that go into the source zip reviewers get. */
const SOURCE_FILES = [
  '.gitignore',
  'LICENSE',
  'PRIVACY.md',
  'README.md',
  'build.mjs',
  'package-lock.json',
  'package.json',
  'playwright.config.mjs',
  'tsconfig.json',
];
const SOURCE_DIRS = ['docs', 'fixtures', 'src', 'tests', 'tools'];

const BUILD_NOTES = `# Building this extension

The submitted package was produced from these sources with Node.js 20+:

    npm ci
    node build.mjs --store --outdir=build
    node tools/package.mjs     # optional: rebuilds both zips in release/

\`build.mjs\` is the whole build. esbuild bundles \`src/\` (entry points at the
bottom of the file) into \`build/content.js\`, \`build/popup/*\` and
\`build/composer.js\` plus one \`build/composer/*\` chunk per language; it copies
\`src/manifest.json\`, the popup's HTML/CSS and the pre-rendered icons from
\`src/icons/\` next to them. \`--store\` only strips the localhost match patterns
that the test fixtures use.

The extension talks to no server of its own: the only traffic it causes is the
\`import()\` of the bundled editor from its own package. The supported sites and
their host patterns live in \`src/sites/hosts.json\`; that file is the single
source for both the content-script and web-accessible-resource matches.

## About that one linter warning

\`npx web-ext lint --source-dir build\` reports 0 errors, 0 notices and one
warning, \`UNSAFE_VAR_ASSIGNMENT\`, pointing at the extension's single dynamic
\`import()\`. Its argument is \`browser.runtime.getURL('composer.js')\` — a file
inside the package, never a remote URL — and the rule simply flags any non-literal
argument. It is what makes the editor (and each language) load on demand instead
of on every page view, so it is deliberate. No code is fetched from anywhere but
this package, and there is no \`eval\` or \`Function\` anywhere in the sources.
`;

function crc32(buf) {
  let c = ~0;
  for (const byte of buf) {
    c ^= byte;
    for (let bit = 0; bit < 8; bit += 1) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** Zip entries are `manifest.json`, never `./manifest.json`. AMO rejects the prefix. */
async function listFiles(dir) {
  const files = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await listFiles(full)));
    else files.push(full);
  }
  return files;
}

async function zip(fromDir, toFile) {
  const parts = [];
  const central = [];
  let offset = 0;
  for (const full of (await listFiles(fromDir)).sort()) {
    const name = path.relative(fromDir, full).replaceAll('\\', '/');
    const data = await readFile(full);
    const compressed = deflateRawSync(data);
    const nameBuf = Buffer.from(name);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    const cen = Buffer.alloc(46);
    cen.writeUInt32LE(0x02014b50, 0);
    cen.writeUInt16LE(20, 4);
    cen.writeUInt16LE(20, 6);
    cen.writeUInt16LE(8, 10);
    cen.writeUInt32LE(crc, 16);
    cen.writeUInt32LE(compressed.length, 20);
    cen.writeUInt32LE(data.length, 24);
    cen.writeUInt16LE(nameBuf.length, 28);
    cen.writeUInt32LE(offset, 42);
    parts.push(local, nameBuf, compressed);
    central.push(cen, nameBuf);
    offset += local.length + nameBuf.length + compressed.length;
  }
  const centralBuf = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  await writeFile(toFile, Buffer.concat([...parts, centralBuf, end]));
}

await rm(buildDir, { recursive: true, force: true });
await rm(sourceDir, { recursive: true, force: true });
await mkdir(releaseDir, { recursive: true });

// 1. The extension itself.
execFileSync(process.execPath, [path.join(root, 'build.mjs'), '--store', `--outdir=${buildDir}`], {
  cwd: root,
  stdio: 'inherit',
});
await zip(buildDir, path.join(releaseDir, `${base}.zip`));

// The stores ask for a listing logo separately from the extension's own icons.
await cp(
  path.join(root, 'src/icons/icon300.png'),
  path.join(releaseDir, `${base}-store-icon-300.png`),
);

// 2. The sources, for the reviewer.
await mkdir(sourceDir, { recursive: true });
for (const file of SOURCE_FILES) {
  await cp(path.join(root, file), path.join(sourceDir, file));
}
for (const dir of SOURCE_DIRS) {
  await cp(path.join(root, dir), path.join(sourceDir, dir), { recursive: true });
}
await writeFile(path.join(sourceDir, 'BUILD.md'), BUILD_NOTES);
await zip(sourceDir, path.join(releaseDir, `${base}-source.zip`));
await rm(sourceDir, { recursive: true, force: true });

const made = (await readdir(releaseDir)).filter((name) => name.startsWith(base));
console.log(`[package] ${made.join('\n[package] ')}`);

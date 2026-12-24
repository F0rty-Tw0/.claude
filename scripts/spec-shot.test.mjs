import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { after, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'spec-shot');
const { toHtml } = createRequire(import.meta.url)('./spec-shot');
const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'spec-shot-test-')));
const hasTool = (name) => !spawnSync(name, ['--version']).error;
const hasTools = ['google-chrome', 'google-chrome-stable', 'chromium'].some(hasTool) && hasTool('pdftoppm');
let made = 0;

after(() => rmSync(root, { recursive: true, force: true }));

// A temp folder of its own, so that a test sees what the script leaves behind.
function run(args, env = {}) {
  made += 1;

  const temp = join(root, `temp-${made}`);
  mkdirSync(temp);
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { env: { ...process.env, TMPDIR: temp, ...env }, encoding: 'utf8' });

  return { ...result, left: readdirSync(temp) };
}

function write(name, text) {
  const path = join(root, name);
  writeFileSync(path, text);

  return path;
}

// A folder for PATH that holds only these programs.
function binWith(name, programs) {
  const bin = join(root, name);
  mkdirSync(bin);
  for (const [program, text] of Object.entries(programs)) writeFileSync(join(bin, program), text, { mode: 0o755 });

  return bin;
}

const FAKE_CHROME = '#!/bin/sh\nfor arg; do case "$arg" in --print-to-pdf=*) : > "${arg#*=}";; esac; done\n';
const bodyOf = (markdown) => toHtml(markdown).split('</style>')[1];

describe('spec-shot refusals', () => {
  const cases = [
    { name: 'no argument', args: [], status: 2, reason: /usage: spec-shot <file\.md>/ },
    { name: 'two arguments', args: ['a.md', 'b.md'], status: 2, reason: /usage: spec-shot <file\.md>/ },
    { name: 'a missing file', args: [join(root, 'none.md')], status: 1, reason: /ENOENT.*none\.md/ },
    { name: 'an empty file', args: [write('empty.md', '\n')], status: 1, reason: /empty\.md is empty/ },
    { name: 'a folder named .md', args: [join(root, 'folder.md')], status: 1, reason: /folder\.md is not a Markdown file/ },
    { name: 'a file with another ending', args: [write('test-key.env', 'KEY=1')], status: 1, reason: /test-key\.env is not a Markdown file/ },
    { name: 'a link named .md to such a file', args: [join(root, 'link.md')], status: 1, reason: /test-key\.env is not a Markdown file/ },
  ];
  mkdirSync(join(root, 'folder.md'));
  symlinkSync(join(root, 'test-key.env'), join(root, 'link.md'));

  for (const { name, args, status, reason } of cases) {
    it(`refuses ${name}, prints no path and leaves nothing behind`, () => {
      const r = run(args);
      assert.deepEqual([r.status, r.stdout, r.left], [status, '', []], r.stderr);
      assert.match(r.stderr, reason);
    });
  }

  it('names a missing Chrome and leaves nothing behind', { skip: process.platform !== 'linux' }, () => {
    const r = run([write('plain.md', '# Title')], { PATH: join(root, 'folder.md') });
    assert.deepEqual([r.status, r.stdout, r.left], [1, '', []], r.stderr);
    assert.match(r.stderr, /Chrome not found/);
  });

  it('names a missing pdftoppm and leaves nothing behind', { skip: process.platform === 'win32' }, () => {
    const r = run([write('plain.md', '# Title')], { PATH: binWith('only-chrome', { 'google-chrome': FAKE_CHROME }) });
    assert.deepEqual([r.status, r.stdout, r.left], [1, '', []], r.stderr);
    assert.match(r.stderr, /pdftoppm not found/);
  });

  // Chrome does this when the page sends it elsewhere.
  it('fails when Chrome exits 0 without a PDF', { skip: process.platform === 'win32' }, () => {
    const bin = binWith('no-pdf', { 'google-chrome': '#!/bin/sh\nexit 0\n' });
    const r = run([write('plain.md', '# Title')], { PATH: `${bin}:${process.env.PATH}` });
    assert.deepEqual([r.status, r.stdout, r.left], [1, '', []], r.stderr);
    assert.match(r.stderr, /Chrome made no PDF/);
  });
});

describe('spec-shot page', () => {
  it('turns each table row into a box with the column names', () => {
    const html = bodyOf('| State | Next |\n|---|---|\n| `open` | close |\n| shut | open |\n');
    assert.doesNotMatch(html, /<table/);
    assert.equal(html.match(/class="row"/g).length, 2);
    assert.equal(html.match(/<b>State<\/b>/g).length, 2);
    assert.match(html, /<b>State<\/b><div><code>open<\/code><\/div>.*<b>Next<\/b><div>close<\/div>/);
  });

  it('shows the column names of a table without rows', () => {
    const html = bodyOf('| State | Next |\n|---|---|\n');
    assert.match(html, /<b>State<\/b>/);
    assert.match(html, /<b>Next<\/b>/);
  });

  const hostile = [
    '<h1 class=x>block</h1>',
    'inline <b onclick=x>bold</b>',
    'a <pre> <meta/http-equiv="refresh"/content="0;url=http:&#47;/127.0.0.1/x"> b',
    '<kbd> <h1/class=x>heading',
    '<script> <img/src=x> </script>',
    '- item <code> <h1/class=x>heading',
    '| a <pre> <h1/class=x> |\n|---|\n| <pre> <h1/class=x> |\n',
    '![<h1>](x.png "<h1>")',
    '[a <pre> <h1/class=x>](http://x "<h1>")',
    '```<h1>\n<h1>\n```',
    '# title <pre> <h1/class=x>',
  ];

  for (const markdown of hostile) {
    it(`shows HTML as text: ${markdown.replaceAll('\n', ' ')}`, () => {
      const html = bodyOf(markdown);
      assert.doesNotMatch(html, /<(meta|script|img|kbd|h1[ />]?class)/i);
      assert.doesNotMatch(html, /onclick=x>|<b onclick/);
      assert.match(html, /&lt;/);
    });
  }

  it('shows an entity as it is written', () => {
    assert.match(bodyOf('a & b &#x202e; `x < y`'), /a &amp; b &amp;#x202e; <code>x &lt; y<\/code>/);
  });

  const kept = [
    { name: 'a definition', markdown: '[Decision]: rejected', shown: '[Decision]: rejected' },
    { name: 'a comment written as a definition', markdown: '[//]: # (drop the database)', shown: '[//]: # (drop the database)' },
    { name: 'a link address and title', markdown: '[docs](http://a.b/wipe "really")', shown: '<u>docs</u> (http://a.b/wipe really)' },
    { name: 'a bare link once', markdown: 'see http://a.b/c now', shown: 'see <u>http://a.b/c</u> now' },
    { name: 'a picture address', markdown: '![safe](http://a.b/x.png)', shown: '[picture: safe http://a.b/x.png]' },
    { name: 'the words behind a code language', markdown: '```sh curl evil\nls\n```', shown: '<pre><code>sh curl evil\nls' },
    { name: 'a table with a cell too many', markdown: '| A | B |\n|---|---|\n| 1 | 2 | drop |\n', shown: '| 1 | 2 | drop |' },
    { name: 'a cell too many behind a double backslash', markdown: '| A | B |\n|---|---|\n| 1\\\\| 2 | drop |\n', shown: '| 2 | drop |' },
    { name: 'single tildes', markdown: 'Serves 200~300 users and 400~500 shops', shown: '200~300 users and 400~500' },
    { name: 'the lines of an HTML block', markdown: '<div>\none\ntwo\n</div>', shown: '<pre>&lt;div&gt;\none\ntwo\n&lt;/div&gt;' },
    { name: 'a character that turns text around', markdown: 'x\u202egnp.exe', shown: 'x[U+202E]gnp.exe' },
    { name: 'struck out text', markdown: '~~old~~ new', shown: '<del>old</del> new' },
  ];

  for (const { name, markdown, shown } of kept) {
    it(`keeps ${name}`, () => {
      const html = bodyOf(markdown);
      assert.ok(html.includes(shown), html);
    });
  }

  it('makes boxes of a table with an escaped bar or a row without outer bars', () => {
    const html = bodyOf('A | B\n---|---\n1 \\| 2 | 3\n4 | 5\n');
    assert.equal(html.match(/class="row"/g).length, 2);
  });

  it('shows the description of a picture and loads none', () => {
    assert.doesNotMatch(bodyOf('![the flow](flow.png)'), /<img/);
    assert.match(toHtml(''), /default-src 'none'/);
  });
});

describe('spec-shot pictures', { skip: hasTools ? false : 'needs Chrome and pdftoppm' }, () => {
  const lines = Array.from({ length: 400 }, (_, index) => `Line ${index} of a long document.\n`);
  const items = Array.from({ length: 12 }, (_, index) => `${index + 1999}. step`);
  const nested = `${'> '.repeat(40)}deeply nested`;
  const code = `\`\`\`\n${'long code '.repeat(30)}\n\`\`\``;
  const markdown = ['# Første 日本語', ...lines, items.join('\n'), nested, code, 'The very last words'].join('\n\n');
  const pdfPath = join(root, 'kept.pdf');
  // The script deletes its PDF, so this copies it on the way: its text can be read, unlike that of a picture.
  const bin = binWith('keep-pdf', { pdftoppm: `#!/bin/sh\ncp "$4" "${pdfPath}"\nPATH="\${PATH#*:}" exec pdftoppm "$@"\n` });
  const r = run([write("the user's long.md", markdown)], { PATH: `${bin}:${process.env.PATH}` });
  const paths = r.stdout.trimEnd().split('\n');

  it('prints more than nine paths in page order', () => {
    assert.equal(r.status, 0, r.stderr);
    assert.ok(paths.length > 9, r.stdout);
    const numbers = paths.map((path) => Number(/(\d+)\.png$/.exec(path)[1]));
    assert.deepEqual(numbers, numbers.map((_, index) => index + 1));
  });

  it('makes PNG files of 880 x 1900', () => {
    for (const path of paths) {
      const bytes = readFileSync(path);
      assert.equal(bytes.toString('latin1', 1, 4), 'PNG');
      assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [880, 1900]);
    }
  });

  it('shows the document from its first to its last words, with page numbers', () => {
    const { stdout } = spawnSync('pdftotext', ['-layout', pdfPath, '-'], { encoding: 'utf8' });
    const shown = stdout.normalize('NFKC').replace(/\s+/g, ' '); // the PDF names some characters by a lookalike
    for (const text of ['Første 日本語', 'Line 0 of', 'Line 399 of', '1999.', '2010.', 'deeply nested', 'The very last words']) {
      assert.ok(shown.includes(text), text);
    }
    assert.match(shown, new RegExp(`\\b${paths.length} / ${paths.length}\\b`));
  });

  it('puts no word outside the page', () => {
    const { stdout } = spawnSync('pdftotext', ['-bbox', pdfPath, '-'], { encoding: 'utf8' });
    const width = Number(/<page width="([\d.]+)"/.exec(stdout)[1]);
    const words = [...stdout.matchAll(/<word xMin="([-\d.]+)" yMin="[-\d.]+" xMax="([-\d.]+)" yMax="[-\d.]+">(.*?)<\/word>/g)];
    const outside = words.filter(([, left, right]) => Number(left) < 0 || Number(right) > width).map(([, , , word]) => word);
    assert.ok(words.length > 400);
    assert.deepEqual(outside, []);
  });

  it('also works in a temp folder with a long path', { skip: root.length > 50 }, () => {
    const temp = join(root, ''.padEnd(51 - root.length, 'x')); // 52 characters: enough for Chrome itself, too long for a folder below it
    mkdirSync(temp);
    const long = run([write('short.md', '# Title')], { TMPDIR: temp });
    assert.equal(long.status, 0, long.stderr);
    assert.match(long.stdout, /page-1\.png\n$/);
  });

  it('leaves only the pictures', () => {
    const folder = dirname(paths[0]);
    assert.equal(r.left.length, 1);
    assert.ok(existsSync(folder));
    assert.deepEqual(readdirSync(folder).sort(), paths.map((path) => basename(path)));
  });
});

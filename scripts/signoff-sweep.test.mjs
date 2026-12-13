import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

const SCRIPT = join(import.meta.dirname, 'signoff-sweep');
const root = mkdtempSync(join(tmpdir(), 'signoff-sweep-'));
let cases = 0;

const OPEN_USER = '- [ ] V1 · first seen 2026-12-01 · user: try the export · ~/x/run.sh';
const OPEN_MAIN = '- [ ] V2 · first seen 2026-12-10 · tests green · pnpm test';
const SELF = '- [x] V3 · closed 2026-12-12 · main self-audit · was: user: smoke the app';
const BY_USER = '- [x] V4 · closed 2026-12-12 · user "looks right" · was: user: check the page';
const LEGACY = '- [x] V5 · closed 2026-11-30 · tests pass';
const CONT = '  detail line of V3';

const text = (...lines) => `${lines.join('\n')}\n`;
const handoffs = (home) => join(home, '.claude', 'handoffs');
const live = (home, project = 'P') => join(handoffs(home), `${project}-SIGNOFFS.md`);
const archive = (home) => join(handoffs(home), 'P-SIGNOFFS-archive.md');

function homeWith(lines, project = 'P') {
  const home = join(root, `case-${cases++}`);
  mkdirSync(handoffs(home), { recursive: true });
  writeFileSync(live(home, project), text(...lines));

  return home;
}

function sweep(home, ...args) {
  const extra = typeof args.at(-1) === 'object' ? args.pop() : {};
  const env = { HOME: home, PATH: process.env.PATH, SIGNOFF_TODAY: '2026-12-13', ...extra };

  return spawnSync(process.execPath, [SCRIPT, ...args], { env, encoding: 'utf8' });
}

// An open line of exactly `length` chars.
function openLineOf(length) {
  const head = '- [ ] V7 · first seen 2026-12-01 · tests · ';

  return head + 'x'.repeat(length - head.length);
}

after(() => rmSync(root, { recursive: true, force: true }));

describe('signoff-sweep', () => {
  describe('GIVEN closed lines with a continuation WHEN run with --apply', () => {
    it('THEN moves closed lines and their continuation to the archive in order', () => {
      const home = homeWith(['# P', OPEN_USER, SELF, CONT, LEGACY]);
      const result = sweep(home, 'P', '--apply');

      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(live(home), 'utf8'), text('# P', OPEN_USER));
      assert.equal(readFileSync(archive(home), 'utf8'), text(SELF, CONT, LEGACY));
      assert.match(result.stdout, new RegExp(`^archived 3 lines to ${archive(home)}$`, 'm'));
    });
  });

  describe('GIVEN closed user: items WHEN run dry', () => {
    it('THEN flags only the one main closed itself', () => {
      const result = sweep(homeWith(['# P', OPEN_USER, SELF, BY_USER, LEGACY]), 'P');

      assert.match(result.stdout, /^self-closed: reopen\? line 3: V3$/m);
      assert.doesNotMatch(result.stdout, /V4|V5/);
    });
  });

  describe('GIVEN open user: items WHEN run with --page', () => {
    it('THEN writes a page of open user: items oldest first with ages and the reply format', () => {
      const newer = '- [ ] V6 · first seen 2026-12-05 · user: open the page · ~/y.html';
      const home = homeWith(['# P', newer, OPEN_USER, OPEN_MAIN, SELF, BY_USER, LEGACY]);
      const result = sweep(home, 'P', '--page');
      const path = join(home, 'html-reports', 'P', '2026-12-13-signoffs.html');
      const page = readFileSync(path, 'utf8');

      assert.equal(result.status, 0, result.stderr);
      assert.match(result.stdout, new RegExp(`^${path}$`, 'm'));
      assert.match(page, /S1\b[\s\S]*V1[\s\S]*12 days[\s\S]*S2\b[\s\S]*V6[\s\S]*8 days/);
      assert.match(page, /S3 ok[\s\S]*S4 no: &lt;why&gt;[\s\S]*S5 skip/);
      assert.doesNotMatch(page, /V2|V3|V4|V5|<script/);
    });
  });

  describe('GIVEN an unparsable - [ line', () => {
    it('THEN reports it and --apply leaves it in the live file', () => {
      const home = homeWith(['# P', '- [ ] broken line', LEGACY]);
      const dry = sweep(home, 'P');
      sweep(home, 'P', '--apply');

      assert.match(dry.stdout, /^unparsed: 2$/m);
      assert.equal(readFileSync(live(home), 'utf8'), text('# P', '- [ ] broken line'));
    });
  });

  describe('GIVEN a 201-char and a 200-char line', () => {
    it('THEN reports only the 201-char one', () => {
      const result = sweep(homeWith(['# P', openLineOf(201), openLineOf(200)]), 'P');

      assert.match(result.stdout, /^over 200: line 2 \(201 chars\)$/m);
      assert.doesNotMatch(result.stdout, /line 3/);
    });
  });

  describe('GIVEN a .bak sibling WHEN run without --apply', () => {
    it('THEN lists the .bak with its size and changes no file', () => {
      const home = homeWith(['# P', OPEN_USER, SELF]);
      const bak = join(handoffs(home), 'P-SIGNOFFS.md.bak1');
      writeFileSync(bak, '12345');
      const before = readFileSync(live(home));
      const result = sweep(home, 'P');

      assert.match(result.stdout, /^bak: P-SIGNOFFS\.md\.bak1 5$/m);
      assert.deepEqual(readFileSync(live(home)), before);
      assert.equal(existsSync(archive(home)), false);
      assert.equal(existsSync(bak), true);
    });
  });

  describe('GIVEN open, closed and user: items WHEN run dry', () => {
    it('THEN prints the counts line last', () => {
      const result = sweep(homeWith([OPEN_USER, OPEN_MAIN, SELF, BY_USER, LEGACY]), 'P');
      const lines = result.stdout.trimEnd().split('\n');

      assert.equal(lines.at(-1), 'signoff-sweep: P: open 2 · closed-to-archive 3 · user: open 1');
    });
  });

  describe('GIVEN a project name with a space, or no file', () => {
    it('THEN sweeps the spaced name and exits 2 on a missing file', () => {
      const home = homeWith(['# Boom Ba', OPEN_USER], 'Boom Ba');
      const spaced = sweep(home, 'Boom Ba');
      const missing = sweep(home, 'Nope');

      assert.equal(spaced.status, 0, spaced.stderr);
      assert.match(spaced.stdout, /^signoff-sweep: Boom Ba: open 1 · closed-to-archive 0 · user: open 1$/m);
      assert.equal(missing.status, 2);
      assert.match(missing.stderr, /signoff-sweep: no file/);
    });
  });

  describe('GIVEN a <project> that is a path', () => {
    it('THEN exits 2 and writes no page outside html-reports/<project>', () => {
      const home = homeWith(['# P', OPEN_USER]);
      writeFileSync(join(handoffs(home), '..-SIGNOFFS.md'), text(OPEN_USER));
      for (const project of ['../P', '..', '-P']) {
        const result = sweep(home, '--page', '--', project);

        assert.equal(result.status, 2, project);
        assert.match(result.stderr, /<project> must be a name, not a path/, project);
      }
      assert.equal(existsSync(join(home, '2026-12-13-signoffs.html')), false);
    });
    it('THEN a dot-led name such as .claude is still a name', () => {
      const home = homeWith(['# P', OPEN_USER]);
      writeFileSync(join(handoffs(home), '.claude-SIGNOFFS.md'), text(OPEN_USER));
      const result = sweep(home, '.claude');

      assert.equal(result.status, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /must be a name/);
    });
  });

  describe('GIVEN a line appended to the live file mid-sweep WHEN run with --apply', () => {
    it('THEN exits 1, keeps the appended line, and writes no archive', () => {
      const home = homeWith(['# P', OPEN_USER, SELF]);
      const added = '- [ ] V9 · first seen 2026-12-13 · tests · late';
      const env = { SIGNOFF_BEFORE_SWAP: `printf '%s\\n' '${added}' >> '${live(home)}'` };
      const result = sweep(home, 'P', '--apply', env);

      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /changed during the sweep; nothing written/);
      assert.equal(readFileSync(live(home), 'utf8'), text('# P', OPEN_USER, SELF, added));
      assert.equal(existsSync(archive(home)), false);
      assert.deepEqual(readdirSync(handoffs(home)).filter((file) => file.endsWith('.tmp')), []);
    });
  });
});

import fs from 'fs';
import path from 'path';

/**
 * Ensures documentation stays aligned with the codebase:
 * - Scans docs/**\/*.md and README.md for relative links into ../src/ or src/
 *   and asserts every target file exists.
 * - Asserts no doc references src/queue, src/db, src/database, or other missing src/ paths.
 * - Asserts no broken relative links to removed or missing .md pages remain.
 */
const ROOT = path.resolve(__dirname, '..');

function listMarkdownFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listMarkdownFiles(full);
    return entry.name.endsWith('.md') ? [full] : [];
  });
}

function getDocFiles(): string[] {
  return [path.join(ROOT, 'README.md'), ...listMarkdownFiles(path.join(ROOT, 'docs'))];
}

export interface BrokenLink {
  doc: string;
  target: string;
  resolved: string;
}

const MARKDOWN_LINK_RE = /\[[^\]]*\]\(([^)]+)\)/g;
const SRC_PATH_RE = /(?:\.\.\/)*src\/[A-Za-z0-9_.\-/*]+/g;

export function findBrokenSourceLinks(docPath: string, content: string): BrokenLink[] {
  const broken: BrokenLink[] = [];
  const docDir = path.dirname(docPath);
  const relDoc = path.relative(ROOT, docPath).replace(/\\/g, '/');

  for (const match of content.matchAll(MARKDOWN_LINK_RE)) {
    const rawTarget = match[1].trim();
    if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;

    const targetPath = rawTarget.split('#')[0].split('?')[0];
    if (!targetPath) continue;

    const isSrcLink = /(?:^|\/)src\//.test(targetPath);
    if (!isSrcLink) continue;

    const resolved = path.resolve(docDir, targetPath);
    if (!fs.existsSync(resolved)) {
      broken.push({
        doc: relDoc,
        target: rawTarget,
        resolved: path.relative(ROOT, resolved).replace(/\\/g, '/'),
      });
    }
  }

  return broken;
}

export function findBrokenMarkdownLinks(docPath: string, content: string): BrokenLink[] {
  const broken: BrokenLink[] = [];
  const docDir = path.dirname(docPath);
  const relDoc = path.relative(ROOT, docPath).replace(/\\/g, '/');

  for (const match of content.matchAll(MARKDOWN_LINK_RE)) {
    const rawTarget = match[1].trim();
    if (/^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;

    const targetPath = rawTarget.split('#')[0].split('?')[0];
    if (!targetPath || !targetPath.endsWith('.md')) continue;

    const resolved = path.resolve(docDir, targetPath);
    if (!fs.existsSync(resolved)) {
      broken.push({
        doc: relDoc,
        target: rawTarget,
        resolved: path.relative(ROOT, resolved).replace(/\\/g, '/'),
      });
    }
  }

  return broken;
}

export function findMissingSourceReferences(docPath: string, content: string): string[] {
  const relDoc = path.relative(ROOT, docPath).replace(/\\/g, '/');
  const missing = new Set<string>();

  for (const match of content.matchAll(SRC_PATH_RE)) {
    const raw = match[0];
    const clean = raw
      .replace(/^(?:\.\.\/)+/, '')
      .replace(/[#?].*$/, '')
      .replace(/[`'"),.:;]+$/, '');

    if (clean.includes('*')) {
      const dir = clean.split('*')[0].replace(/\/$/, '');
      if (!fs.existsSync(path.join(ROOT, dir))) {
        missing.add(`${relDoc}: ${raw}`);
      }
    } else if (!fs.existsSync(path.join(ROOT, clean))) {
      missing.add(`${relDoc}: ${raw}`);
    }
  }

  return [...missing];
}

describe('documentation source and page links', () => {
  const docFiles = getDocFiles();

  it('scans README.md and docs/**/*.md', () => {
    expect(docFiles.length).toBeGreaterThan(1);
    expect(docFiles.some((f) => path.basename(f) === 'README.md')).toBe(true);
  });

  it('every relative link into ../src/ or src/ points to an existing file', () => {
    const broken: BrokenLink[] = [];
    for (const docPath of docFiles) {
      const content = fs.readFileSync(docPath, 'utf8');
      broken.push(...findBrokenSourceLinks(docPath, content));
    }
    expect(broken).toEqual([]);
  });

  it('no doc references src/queue, src/db, src/database or other missing src/ paths', () => {
    const forbidden: string[] = [];
    const missing: string[] = [];

    for (const docPath of docFiles) {
      const content = fs.readFileSync(docPath, 'utf8');
      const relDoc = path.relative(ROOT, docPath).replace(/\\/g, '/');

      if (/\bsrc\/(?:queue|db|database)\b/.test(content)) {
        forbidden.push(relDoc);
      }
      missing.push(...findMissingSourceReferences(docPath, content));
    }

    expect(forbidden).toEqual([]);
    expect(missing).toEqual([]);
  });

  it('no broken relative links to removed or missing markdown pages remain', () => {
    const broken: BrokenLink[] = [];
    for (const docPath of docFiles) {
      const content = fs.readFileSync(docPath, 'utf8');
      broken.push(...findBrokenMarkdownLinks(docPath, content));
    }
    expect(broken).toEqual([]);
  });

  it('detects when a doc links to a missing src/ file', () => {
    const fakeDoc = path.join(ROOT, 'docs', 'example.md');
    const brokenFromDocs = findBrokenSourceLinks(
      fakeDoc,
      'See [missing module](../src/queue/nonexistent.ts) for details.',
    );
    expect(brokenFromDocs).toEqual([
      {
        doc: 'docs/example.md',
        target: '../src/queue/nonexistent.ts',
        resolved: 'src/queue/nonexistent.ts',
      },
    ]);

    const fakeReadme = path.join(ROOT, 'README.md');
    const brokenFromReadme = findBrokenSourceLinks(
      fakeReadme,
      'See [missing db](src/database/index.ts).',
    );
    expect(brokenFromReadme).toEqual([
      {
        doc: 'README.md',
        target: 'src/database/index.ts',
        resolved: 'src/database/index.ts',
      },
    ]);
  });
});

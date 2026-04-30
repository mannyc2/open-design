// Design-system registry. Scans <projectRoot>/design-systems/* for DESIGN.md
// files. Title comes from the first H1. Category comes from a
// `> Category: <name>` blockquote line beneath the H1. Summary is the first
// paragraph between the H1 and the next heading (Category line stripped).

import { readdir } from 'node:fs/promises';
import path from 'node:path';

// ── Regexes (hoisted to module scope for clarity and to avoid recompilation) ──

const TITLE_RE = /^#\s+(.+?)\s*$/m;
const H1_RE = /^#\s+/;
const HEADING_RE = /^#{1,6}\s+/;
const CATEGORY_LINE_RE = /^>\s*Category:.*$/gim;
const CATEGORY_VALUE_RE = /^>\s*Category:\s*(.+?)\s*$/im;
const BLOCKQUOTE_PREFIX_RE = /^>\s*/gm;
const SWATCH_RE_A = /^[\s>*-]*\**\s*([A-Za-z][A-Za-z0-9 /&()+_-]{1,40}?)\s*\**\s*[:：]\s*`?(#[0-9a-fA-F]{3,8})/gm;
const SWATCH_RE_B = /\*\*([A-Za-z][A-Za-z0-9 /&()+_-]{1,40}?)\*\*\s*\(?\s*`?(#[0-9a-fA-F]{3,8})/g;
const HEX_RE = /^#([0-9a-fA-F]{3,8})$/;

// ── Swatch hint arrays (ordered by priority) ──

const BG_HINTS = ['page background', 'background', 'canvas', 'paper', 'surface'];
const FG_HINTS = ['heading', 'foreground', 'ink', 'fg', 'text', 'navy', 'graphite'];
const ACCENT_HINTS = ['primary brand', 'brand primary', 'accent', 'brand', 'primary'];
const SUPPORT_HINTS = ['border', 'divider', 'rule', 'muted', 'secondary', 'subtle'];

// ── ID validation (prevents path traversal from external input) ──

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function assertValidId(id) {
  if (!ID_RE.test(id)) throw new Error(`invalid design system id: ${id}`);
}

// ── Public API ──

export async function listDesignSystems(root) {
  let entries = [];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return [];
  }
  const results = await Promise.all(
    entries
      .filter((e) => e.isDirectory())
      .map(async (entry) => {
        const designPath = path.join(root, entry.name, 'DESIGN.md');
        try {
          const raw = await Bun.file(designPath).text();
          return parseDesignSystem(entry.name, raw);
        } catch {
          return null;
        }
      }),
  );
  return results.filter((r) => r !== null);
}

export async function readDesignSystem(root, id) {
  assertValidId(id);
  const file = path.join(root, id, 'DESIGN.md');
  try {
    return await Bun.file(file).text();
  } catch (err) {
    if (isEnoent(err)) return null;
    throw err;
  }
}

// ── Parsing (pure string → object, no FS) ──

function parseDesignSystem(id, raw) {
  const titleMatch = TITLE_RE.exec(raw);
  const title = cleanTitle(titleMatch?.[1] ?? id);
  const { category, summary } = parseFrontmatter(raw);
  return {
    id,
    title,
    category,
    summary,
    swatches: extractSwatches(raw),
    body: raw,
  };
}

function parseFrontmatter(raw) {
  const lines = raw.split(/\r?\n/);
  const firstH1 = lines.findIndex((l) => H1_RE.test(l));
  let summary = '';
  if (firstH1 !== -1) {
    const afterH1 = lines.slice(firstH1 + 1);
    const nextHeading = afterH1.findIndex((l) => HEADING_RE.test(l));
    const window = (nextHeading === -1 ? afterH1 : afterH1.slice(0, nextHeading))
      .join('\n')
      .replace(CATEGORY_LINE_RE, '')
      .replace(BLOCKQUOTE_PREFIX_RE, '')
      .trim();
    summary = window.split(/\n\n/)[0]?.slice(0, 240) ?? '';
  }
  const catMatch = CATEGORY_VALUE_RE.exec(raw);
  const category = catMatch?.[1] ?? 'Uncategorized';
  return { category, summary };
}

// Strip boilerplate like "Design System Inspired by Cohere" → "Cohere" so
// the picker dropdown reads cleanly. Hand-authored titles that don't match
// the pattern (e.g. "Neutral Modern") pass through unchanged.
function cleanTitle(raw) {
  return raw
    .replace(/^Design System (Inspired by|for)\s+/i, '')
    .trim();
}

// ── Swatch extraction ──

/**
 * Pull 4 representative colors from a DESIGN.md so the picker can render
 * a tiny swatch row next to each system. Order: [bg, support, fg, accent].
 *
 * @param {string} raw  Markdown body of DESIGN.md
 * @returns {string[]}  4 hex strings, or [] if extraction fails.
 */
function extractSwatches(raw) {
  const colors = [];
  const seen = new Set();
  function push(name, value) {
    const cleanName = name.replace(/[*_`]+/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const v = normalizeHex(value);
    if (!v) return;
    const key = `${cleanName}|${v}`;
    if (seen.has(key)) return;
    seen.add(key);
    colors.push({ name: cleanName, value: v });
  }

  for (const m of raw.matchAll(SWATCH_RE_A)) push(m[1], m[2]);
  for (const m of raw.matchAll(SWATCH_RE_B)) push(m[1], m[2]);
  if (colors.length === 0) return [];

  const bg = pickByHint(colors, BG_HINTS) ?? '#ffffff';
  const fg = pickByHint(colors, FG_HINTS) ?? '#111111';
  const accent =
    pickByHint(colors, ACCENT_HINTS)
    ?? colors.find((c) => !isNeutralHex(c.value))?.value
    ?? colors[0]?.value
    ?? '#888888';
  const support =
    pickByHint(colors, SUPPORT_HINTS)
    ?? colors.find(
      (c) => isNeutralHex(c.value) && c.value !== bg && c.value !== fg,
    )?.value
    ?? '#cccccc';

  return [bg, support, fg, accent];
}

function pickByHint(colors, hints) {
  for (const h of hints) {
    const found = colors.find((c) => c.name.includes(h));
    if (found) return found.value;
  }
  return null;
}

function isNeutralHex(hex) {
  if (!/^#[0-9a-f]{6}$/.test(hex)) return false;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return Math.max(r, g, b) - Math.min(r, g, b) < 10;
}

function normalizeHex(raw) {
  if (typeof raw !== 'string') return null;
  const m = HEX_RE.exec(raw.trim());
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3 || hex.length === 4) {
    hex = hex.split('').map((c) => c + c).join('');
  }
  // Drop alpha channel — swatches are RGB only.
  return '#' + hex.slice(0, 6).toLowerCase();
}

// ── Helpers ──

function isEnoent(err) {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    err.code === 'ENOENT'
  );
}

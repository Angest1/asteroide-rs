import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { dirname, join, resolve } from 'node:path';

import {
  deepMergeCatalog,
  detectSystemLocale,
  interpolate,
  registerCatalog,
  setActiveLocaleSync,
  t,
  tPlural,
} from '../frontend/js/i18n.js';
import { fmtTokens } from '../frontend/js/format.js';

const ROOT = resolve(import.meta.dirname, '..');
const en = JSON.parse(readFileSync(resolve(ROOT, 'frontend/locales/en.json'), 'utf8'));
const es = JSON.parse(readFileSync(resolve(ROOT, 'frontend/locales/es.json'), 'utf8'));

function flattenKeys(obj, prefix = '', out = new Map()) {
  for (const [k, v] of Object.entries(obj)) {
    if (k === '_meta') continue;
    const path = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      flattenKeys(v, path, out);
    } else if (typeof v === 'string') {
      out.set(path, v);
    }
  }
  return out;
}

function extractVars(str) {
  const vars = new Set();
  for (const m of String(str).matchAll(/\{([a-zA-Z0-9_]+)\}/g)) {
    vars.add(m[1]);
  }
  return [...vars].sort();
}

describe('i18n locale catalogs parity & metadata', () => {
  it('both en.json and es.json declare complete _meta blocks', () => {
    for (const [code, doc] of [['en', en], ['es', es]]) {
      assert.equal(doc._meta?.code, code);
      assert.ok(typeof doc._meta?.name === 'string' && doc._meta.name.length > 0);
      assert.ok(typeof doc._meta?.nativeName === 'string' && doc._meta.nativeName.length > 0);
      assert.ok(doc._meta?.direction === 'ltr' || doc._meta?.direction === 'rtl');
    }
  });

  it('es.json and en.json have the exact same keys and no empty values', () => {
    const enMap = flattenKeys(en);
    const esMap = flattenKeys(es);

    const missingInEs = [...enMap.keys()].filter((k) => !esMap.has(k));
    const extraInEs = [...esMap.keys()].filter((k) => !enMap.has(k));

    assert.deepEqual(missingInEs, [], `Missing keys in es.json: ${missingInEs.join(', ')}`);
    assert.deepEqual(extraInEs, [], `Extra keys in es.json: ${extraInEs.join(', ')}`);

    for (const [k, v] of enMap) assert.ok(v.trim().length > 0, `Empty value in en.json at ${k}`);
    for (const [k, v] of esMap) assert.ok(v.trim().length > 0, `Empty value in es.json at ${k}`);
  });

  it('es.json and en.json have identical {placeholder} variables for every key', () => {
    const enMap = flattenKeys(en);
    const esMap = flattenKeys(es);

    for (const [key, enVal] of enMap) {
      const esVal = esMap.get(key);
      assert.deepEqual(
        extractVars(esVal),
        extractVars(enVal),
        `Placeholder mismatch at "${key}": en=${JSON.stringify(extractVars(enVal))} vs es=${JSON.stringify(extractVars(esVal))}`,
      );
    }
  });
});

describe('i18n auto-detection, fallback, interpolation & pluralization', () => {
  it('detectSystemLocale resolves regional variants and falls back safely to en', () => {
    assert.equal(detectSystemLocale(['en', 'es'], ['es-CL', 'en-US']), 'es');
    assert.equal(detectSystemLocale(['en', 'es'], ['es-ES']), 'es');
    assert.equal(detectSystemLocale(['en', 'es'], ['es']), 'es');
    assert.equal(detectSystemLocale(['en', 'es'], ['en-US']), 'en');
    assert.equal(detectSystemLocale(['en', 'es'], ['ja-JP', 'ko-KR']), 'en');
    assert.equal(detectSystemLocale(['en', 'es', 'fr'], ['fr-CA', 'en-US']), 'fr');
    assert.equal(detectSystemLocale(['en', 'es', 'pt-br'], ['pt-BR']), 'pt-br');
    assert.equal(detectSystemLocale(['en', 'es'], []), 'en');
  });

  it('deepMergeCatalog and t() fall back to canonical English for missing/empty keys and unknown locales', () => {
    registerCatalog('en', en);
    registerCatalog('es', es);
    registerCatalog('fr', {
      _meta: { code: 'fr', name: 'French', nativeName: 'Français', direction: 'ltr' },
      common: { save: 'Enregistrer', cancel: '   ' },
    });

    setActiveLocaleSync('fr');
    assert.equal(t('common.save'), 'Enregistrer');
    assert.equal(t('common.cancel'), 'Cancel');
    assert.equal(t('header.settings'), 'Settings');

    setActiveLocaleSync('zz-nonexistent');
    assert.equal(t('header.settings'), 'Settings');

    const merged = deepMergeCatalog({ a: 'One', b: { c: 'Two', d: 'Three' } }, { b: { c: '' } });
    assert.deepEqual(merged, { a: 'One', b: { c: 'Two', d: 'Three' } });
  });

  it('supports named interpolation and singular/plural resolution', () => {
    registerCatalog('en', en);
    registerCatalog('es', es);

    setActiveLocaleSync('en');
    assert.equal(interpolate('Hello {agent} at {time}', { agent: 'Claude', time: '10:00' }), 'Hello Claude at 10:00');
    assert.equal(tPlural('pip.active', 1), '1 active');
    assert.equal(tPlural('pip.active', 4), '4 active');
    assert.equal(tPlural('graph.eventsCount', 1), '1 event');
    assert.equal(tPlural('graph.eventsCount', 12), '12 events');

    setActiveLocaleSync('es');
    assert.equal(tPlural('pip.active', 1), '1 activo');
    assert.equal(tPlural('pip.active', 4), '4 activos');
    assert.equal(tPlural('graph.eventsCount', 1), '1 evento');
    assert.equal(tPlural('graph.eventsCount', 12), '12 eventos');
  });
});

describe('unified compact token formatter', () => {
  it('formats tokens consistently with k/M/B suffixes across en and es (never mil M)', () => {
    assert.equal(fmtTokens(420, 'en'), '420');
    assert.equal(fmtTokens(1_250, 'en'), '1.25k');
    assert.equal(fmtTokens(12_340, 'en'), '12.3k');
    assert.equal(fmtTokens(19_130_000, 'en'), '19.13M');
    assert.equal(fmtTokens(1_060_000_000, 'en'), '1.06B');

    const esMillions = fmtTokens(19_130_000, 'es');
    const esBillions = fmtTokens(1_060_000_000, 'es');
    assert.ok(esMillions.endsWith('M'), `Expected M suffix, got ${esMillions}`);
    assert.ok(esBillions.endsWith('B'), `Expected B suffix, got ${esBillions}`);
    assert.ok(!esBillions.includes('mil M'), `Must never emit 'mil M', got ${esBillions}`);
  });
});

describe('frontend ES module graph integrity', () => {
  it('every relative named import across frontend/**/*.js resolves to an existing export', () => {
    const files = [];
    const walk = (dir) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith('.js')) files.push(full);
      }
    };
    walk(resolve(ROOT, 'frontend'));

    const exportsMap = new Map();
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      const exps = new Set();
      for (const m of src.matchAll(/export\s+(?:async\s+)?(?:function|const|let|var|class)\s+([A-Za-z0-9_$]+)/g)) {
        exps.add(m[1]);
      }
      for (const m of src.matchAll(/export\s*\{([^}]+)\}/g)) {
        for (const part of m[1].split(',')) {
          const clean = part.trim().split(/\s+as\s+/).pop().trim();
          if (clean) exps.add(clean);
        }
      }
      exportsMap.set(resolve(f), exps);
    }

    const errors = [];
    for (const f of files) {
      const src = readFileSync(f, 'utf8');
      for (const m of src.matchAll(/import\s*\{([^}]+)\}\s*from\s*['"]([^'"]+)['"]/g)) {
        const spec = m[2];
        if (!spec.startsWith('.')) continue;
        const target = resolve(dirname(f), spec);
        const exps = exportsMap.get(target);
        if (!exps) {
          errors.push(`Missing file: ${f} -> ${spec}`);
          continue;
        }
        for (const part of m[1].split(',')) {
          const name = part.trim().split(/\s+as\s+/)[0].trim();
          if (name && !exps.has(name)) {
            errors.push(`Missing export '${name}' imported by ${f} from ${spec}`);
          }
        }
      }
    }
    assert.deepEqual(errors, [], errors.join('\n'));
  });
});

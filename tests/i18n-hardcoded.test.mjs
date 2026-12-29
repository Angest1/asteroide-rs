import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { join, resolve } from 'node:path';

import { lookupKey } from '../frontend/js/i18n.js';

const FRONTEND = resolve(import.meta.dirname, '../frontend');
const en = JSON.parse(readFileSync(join(FRONTEND, 'locales/en.json'), 'utf8'));
const files = readdirSync(FRONTEND, { recursive: true })
  .map((name) => name.replaceAll('\\', '/'))
  .filter((name) => /\.(js|html)$/.test(name) && !name.startsWith('vendor/'))
  .map((name) => [name, readFileSync(join(FRONTEND, name), 'utf8')]);

const LITERAL = /'(?:[^'\\\n]|\\.)*'|"(?:[^"\\\n]|\\.)*"|`(?:[^`\\]|\\.)*`/g;
const SPANISH = /[áéíóúñ¿¡]|(?<![\w-])(?:hace|sin|falta|archivos?|agentes?|carpetas?|proyectos?|comandos?|eventos?|conversaci|cerrar|cancelar|aceptar|confirmar|copiar|copiado|cargando|buscar|todas?|todo|ahora|peso|toques|desde|en curso|en vivo)(?![\w-])/i;

/** Code without comments, imports or the name each language gives itself. */
function code(name, text) {
  if (name.endsWith('.html')) return text.replace(/<!--[\s\S]*?-->/g, '');
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|import )/.test(line) && !line.includes('nativeName: '))
    .join('\n');
}

describe('texts of the interface', () => {
  it('has a catalog entry for every key that the interface names', () => {
    const missing = [];
    for (const [name, text] of files) {
      const plain = [...text.matchAll(/\b(?:t|tr)\('([\w.]+)'/g), ...text.matchAll(/data-i18n[\w-]*="([^"]+)"/g), ...text.matchAll(/i18n(?:Title|AriaLabel|Placeholder)? = '([^']+)'/g)];
      for (const [, key] of plain) if (lookupKey(en, key) === undefined) missing.push(`${name}: ${key}`);
      for (const [, key] of text.matchAll(/\btPlural\('([\w.]+)'/g)) {
        for (const form of ['one', 'other']) if (lookupKey(en, `${key}_${form}`) === undefined) missing.push(`${name}: ${key}_${form}`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('writes no Spanish text outside the catalogs', () => {
    const found = [];
    for (const [name, text] of files) {
      const body = code(name, text);
      const parts = name.endsWith('.html')
        ? [...body.matchAll(/>([^<>]+)</g), ...body.matchAll(/\s(?:title|aria-label|placeholder|data-name|alt|content)="([^"]*)"/g)].map((m) => m[1])
        : body.match(LITERAL) || [];
      for (const part of parts) if (SPANISH.test(part)) found.push(`${name}: ${part.trim().slice(0, 90)}`);
    }
    assert.deepEqual(found, []);
  });
});

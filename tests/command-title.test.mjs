/** Name of a command when its agent gives none. */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerCatalog, setActiveLocaleSync } from '../frontend/js/i18n.js';
import { commandTitle } from '../frontend/js/command-title.js';

registerCatalog('es', JSON.parse(readFileSync(new URL('../frontend/locales/es.json', import.meta.url), 'utf8')));
setActiveLocaleSync('es');

const CASES = [
  ['cd "/e/my app"; cat src/a.rs src/b.rs | head -20', 'Lee a.rs y 1 más'],
  ["cd x && grep -n 'foo bar' -r src | cut -c1-90", 'Busca «foo bar»'],
  ["sed -n 1,40p src/a.js; sed -i 's/a/b/' src/b.js", 'Lee a.js · Escribe b.js'],
  ["cat > out/new.py <<'E'\nrm -rf /; cargo test\nE\npython out/new.py", 'Escribe new.py · Ejecuta new.py'],
  ["python - <<'E'\nimport os\n[output truncated]", 'Ejecuta un script de python'],
  ['S="C:/a b"; for i in 1 2; do curl -s http://127.0.0.1:80/api?token=x && break; sleep 1; done', 'Consulta 127.0.0.1:80/api'],
  ['timeout 60 cargo test -q --workspace 2>&1 | tail -5', 'Ejecuta cargo test'],
  ["bash -lc 'cd x && git status --short'", 'Ejecuta git status'],
  ['node tools/exec.mjs -- npm run build', 'Ejecuta npm run build'],
  ['powershell.exe -Command "Get-Content -Path src\\main.rs | Select-Object -First 20"', 'Lee main.rs'],
  ['$x = 1; Remove-Item C:\\temp\\a.txt', 'Borra a.txt'],
  ['cd foo', 'cd foo'],
  ['', ''],
];

describe('command titles', () => {
  for (const [command, title] of CASES) it(title || 'empty', () => assert.equal(commandTitle(command), title));

  it('is short and quick even for a huge or broken command', () => {
    const start = performance.now();
    for (const text of [`"${'a'.repeat(200_000)}`, `cat <<E\n${'x\n'.repeat(90_000)}`, 'x'.repeat(200_000), '((('.repeat(9_000)]) {
      assert.ok(commandTitle(text).length < 130);
    }
    assert.ok(performance.now() - start < 1_000);
  });
});

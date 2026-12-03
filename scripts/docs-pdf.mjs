#!/usr/bin/env node
/**
 * Regenera los PDF de `docs/` (manual y dossier) a partir de su markdown.
 *
 * Chrome headless convierte el markdown en la propia página (marked + mermaid
 * desde jsDelivr) e imprime: no agrega dependencias al proyecto. Necesita red y
 * Chrome instalado (`CHROME_PATH` para otra ruta).
 *
 * Uso: npm run docs:pdf [-- MANUAL_USUARIO DOSSIER_TECNICO]
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DOCS = join(dirname(fileURLToPath(import.meta.url)), '..', 'docs');
const DEFAULT_DOCS = ['MANUAL_USUARIO', 'DOSSIER_TECNICO'];
const CHROME =
  process.env.CHROME_PATH ?? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const CSS = `
  @page { size: Letter; margin: 18mm 16mm; }
  body { font: 11pt/1.5 -apple-system, "Segoe UI", Helvetica, Arial, sans-serif; color: #1e293b; }
  h1, h2, h3 { color: #0f172a; line-height: 1.25; break-after: avoid; }
  h1 { font-size: 22pt; border-bottom: 2px solid #4d7c0f; padding-bottom: 4px; }
  h2 { font-size: 16pt; margin-top: 1.6em; border-bottom: 1px solid #e2e8f0; padding-bottom: 2px; }
  h3 { font-size: 13pt; }
  table { border-collapse: collapse; width: 100%; margin: 0.8em 0; font-size: 10pt; break-inside: avoid; }
  th, td { border: 1px solid #cbd5e1; padding: 4px 6px; text-align: left; vertical-align: top; }
  th { background: #f1f5f9; }
  code { font: 9.5pt Menlo, Consolas, monospace; background: #f1f5f9; padding: 0 3px; border-radius: 3px; }
  pre { background: #f8fafc; border: 1px solid #e2e8f0; padding: 8px; overflow-wrap: anywhere; white-space: pre-wrap; }
  pre code { background: none; padding: 0; }
  blockquote { border-left: 3px solid #84cc16; margin: 0.8em 0; padding: 0.2em 0.8em; color: #475569; }
  img, .mermaid svg { max-width: 100%; }
  .mermaid { text-align: center; break-inside: avoid; }
`;

function html(markdown) {
  // El markdown viaja como JSON: así no hay que escapar nada dentro del HTML.
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><style>${CSS}</style>
<script src="https://cdn.jsdelivr.net/npm/marked@18/lib/marked.umd.js"></script>
<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>
</head><body><main id="doc"></main><script>
  const doc = document.getElementById('doc');
  doc.innerHTML = marked.parse(${JSON.stringify(markdown)});
  for (const code of doc.querySelectorAll('pre code.language-mermaid')) {
    const div = document.createElement('div');
    div.className = 'mermaid';
    div.textContent = code.textContent;
    code.parentElement.replaceWith(div);
  }
  mermaid.initialize({ startOnLoad: false, theme: 'neutral' });
  mermaid.run();
</script></body></html>`;
}

const names = process.argv.slice(2).length ? process.argv.slice(2) : DEFAULT_DOCS;
for (const name of names) {
  // El HTML va junto al .md para que las imágenes relativas (arquitectura.png) resuelvan.
  const tmp = join(DOCS, `.${name}.pdf.html`);
  const out = join(DOCS, `${name}.pdf`);
  writeFileSync(tmp, html(readFileSync(join(DOCS, `${name}.md`), 'utf8')));
  try {
    execFileSync(
      CHROME,
      [
        '--headless',
        '--disable-gpu',
        '--no-pdf-header-footer',
        '--virtual-time-budget=20000',
        `--print-to-pdf=${out}`,
        `file://${tmp}`,
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
  } finally {
    rmSync(tmp, { force: true });
  }
  console.log(`docs/${name}.pdf`);
}

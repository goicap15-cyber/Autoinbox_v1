#!/usr/bin/env node
/**
 * build-protected.js
 * Builds protected (obfuscated/minified) backend and Chrome extension artifacts
 * into release/desktop/build/server and release/desktop/build/extension
 * WITHOUT modifying any original source files in desktop/.
 *
 * Strategy:
 * - Backend & Extension files that serialize inner functions to Chrome
 *   (chrome.scripting.executeScript / Puppeteer .evaluate) are minified &
 *   mangled with esbuild (100% self-contained, zero ReferenceError risk).
 * - All other JS files are heavily obfuscated with javascript-obfuscator
 *   (RC4 string array, hexadecimal identifiers, control-flow flattening,
 *   split strings, numeric expressions).
 * - Every output JS file is syntax-verified with vm.Script before completion.
 */

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const esbuild = require('esbuild');
const JavaScriptObfuscator = require('javascript-obfuscator');

const ROOT_DIR = path.join(__dirname, '../..');
const SERVER_SRC = path.join(ROOT_DIR, 'desktop/backend');
const SERVER_OUT = path.join(ROOT_DIR, 'release/desktop/build/server');
const EXT_SRC = path.join(ROOT_DIR, 'desktop/extension');
const EXT_OUT = path.join(ROOT_DIR, 'release/desktop/build/extension');

const SERIALIZES_TO_BROWSER_RE = /\bexecuteScript\b|\.evaluate\s*\(/;

const OBFUSCATE_OPTIONS = {
  compact: true,
  controlFlowFlattening: true,
  controlFlowFlatteningThreshold: 0.3,
  deadCodeInjection: false,
  debugProtection: false,
  disableConsoleOutput: false,
  identifierNamesGenerator: 'hexadecimal',
  numbersToExpressions: true,
  renameGlobals: false,
  selfDefending: false,
  simplify: true,
  splitStrings: true,
  splitStringsChunkLength: 6,
  stringArray: true,
  stringArrayCallsTransform: true,
  stringArrayEncoding: ['rc4'],
  stringArrayIndexShift: true,
  stringArrayRotate: true,
  stringArrayShuffle: true,
  stringArrayWrappersCount: 1,
  stringArrayWrappersType: 'variable',
  stringArrayThreshold: 0.85,
  transformObjectKeys: false,
  unicodeEscapeSequence: false,
};

function protectJsSource(source, relPath, target = 'node20') {
  const mustStaySelfContained = SERIALIZES_TO_BROWSER_RE.test(source);
  let output;
  let mode;

  if (mustStaySelfContained) {
    const res = esbuild.transformSync(source, {
      loader: 'js',
      minify: true,
      target,
      legalComments: 'none',
    });
    output = res.code;
    mode = 'minify-safe';
  } else {
    output = JavaScriptObfuscator.obfuscate(source, OBFUSCATE_OPTIONS).getObfuscatedCode();
    mode = 'obfuscate-rc4';
  }

  // Verify generated JS parses cleanly (Node CommonJS wrapper check)
  try {
    new vm.Script(`(function(exports,require,module,__filename,__dirname){\n${output}\n})`, { filename: relPath });
  } catch (err) {
    console.warn(`[warn] Syntax check failed after ${mode} for ${relPath} (${err.message}) — falling back to esbuild minify`);
    const fallback = esbuild.transformSync(source, {
      loader: 'js',
      minify: true,
      target,
      legalComments: 'none',
    });
    output = fallback.code;
    mode = 'minify-fallback';
  }

  return { output, mode };
}

function buildTree(srcDir, outDir, { label, target, copyFilter }) {
  if (fs.existsSync(outDir)) {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outDir, { recursive: true });

  const stats = { obfuscated: 0, minified: 0, copied: 0 };

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const srcPath = path.join(dir, entry.name);
      const rel = path.relative(srcDir, srcPath);
      const outPath = path.join(outDir, rel);

      if (entry.isDirectory()) {
        fs.mkdirSync(outPath, { recursive: true });
        walk(srcPath);
        continue;
      }

      if (entry.name.endsWith('.js')) {
        const raw = fs.readFileSync(srcPath, 'utf8');
        const { output, mode } = protectJsSource(raw, `${label}/${rel}`, target);
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, output, 'utf8');
        if (mode === 'obfuscate-rc4') stats.obfuscated++;
        else stats.minified++;
      } else if (!copyFilter || copyFilter(entry.name)) {
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.copyFileSync(srcPath, outPath);
        stats.copied++;
      }
    }
  }

  const startedAt = Date.now();
  walk(srcDir);
  const sec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`[${label}] Done in ${sec}s — obfuscated(RC4): ${stats.obfuscated}, minified(safe): ${stats.minified}, copied: ${stats.copied}`);
}

console.log('=== Building Protected Artifacts (Source untouched) ===');
buildTree(SERVER_SRC, SERVER_OUT, {
  label: 'backend',
  target: 'node20',
  copyFilter: (name) => name.endsWith('.sql'),
});
buildTree(EXT_SRC, EXT_OUT, {
  label: 'extension',
  target: 'chrome120',
  copyFilter: () => true,
});
console.log('=== Protected Artifacts Ready ===');

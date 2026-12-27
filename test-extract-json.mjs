// node --import ./test-stub-cloudflare.mjs test-extract-json.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
const src = fs.readFileSync('./worker.js', 'utf8');
const get = n => { const i = src.indexOf('function ' + n + '('); return src.slice(i, src.indexOf('\nfunction ', i + 5)); };
const code = ['stripJsonFences', 'repairEscapedUnicode', 'repairEscapedUnicodeDeep', 'reparerJson', 'enrichJsonParseError', 'dernierObjetJsonValide', 'extractJson'].map(get).join('\n');
const extractJson = new Function(code + '\nreturn extractJson;')();
// cas réel du 27/12 : premier JSON, « Attends », second JSON
const t = '```json\n{"slack1": {"titre": "A"}, "slack3": {"titre": "B { x }", "contenu": "v\\"}"}\n}\n```\nAttends, je dois répondre uniquement avec le JSON final.\n```json\n{"slack1": {"titre": "FINAL"}, "slack3": {"titre": "C"}}\n```';
assert.equal(extractJson(t).slack1.titre, 'FINAL');
assert.equal(extractJson('{"a": 1}').a, 1);                       // cas normal
assert.equal(extractJson('Voici :\n```json\n{"a": {"b": 2}}\n```').a.b, 2); // fences
console.log('extractJson : OK');

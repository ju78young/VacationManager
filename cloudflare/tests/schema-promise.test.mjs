import { readFileSync } from 'node:fs';
const src = readFileSync(new URL('../src/worker.js', import.meta.url), 'utf8');
if (/schemaReady/.test(src)) throw new Error('전역 schemaReady Promise 재사용 금지 (cross-request 오류)');
if (!/let schemaDone = false/.test(src)) throw new Error('schemaDone boolean 필요');
console.log('schema-promise.test.mjs 통과');

// Дата выполнения: местная дата телефона, не UTC (lib/work-date.ts).
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path');
const ts=require('typescript'),root=path.resolve(__dirname,'..');
const m={exports:{}};
new Function('require','module','exports',ts.transpileModule(fs.readFileSync(path.join(root,'src/lib/work-date.ts'),'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText)(()=>({}),m,m.exports);
const {localIsoDate,recentWorkDates}=m.exports;
test('local date, today first, 7 consecutive days',()=>{
  const now=new Date(2026,11,8,3,30);
  assert.equal(localIsoDate(now),'2026-12-08');
  const list=recentWorkDates(now);
  assert.equal(list.length,7);
  assert.deepEqual(list.slice(0,3).map(x=>x.iso),['2026-12-08','2026-12-07','2026-12-06']);
  assert.equal(recentWorkDates(new Date(2026,0,1,10))[1].iso,'2025-12-31');
});

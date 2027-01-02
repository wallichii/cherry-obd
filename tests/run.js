// 运行 tests/ 下全部 test_*.js（bun tests/run.js）
const fs = require('fs')
const path = require('path')
const { spawnSync } = require('child_process')

const dir = __dirname
const files = fs.readdirSync(dir).filter(f => /^test_.*\.js$/.test(f)).sort()
let failed = 0

for (const f of files) {
  console.log('\n=== ' + f + ' ===')
  const r = spawnSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit' })
  if (r.status !== 0) failed++
}

console.log('\n' + (failed ? failed + ' test file(s) failed' : 'ALL TEST FILES PASSED'))
process.exit(failed ? 1 : 0)

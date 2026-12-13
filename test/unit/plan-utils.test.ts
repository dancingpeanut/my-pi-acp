import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildBypassTransitionReminder,
  buildPlanFilePath,
  buildPlanModeReminder,
  checkPlanBashCommand,
  extractPlanSteps,
  isPlanFilePath,
  resolvePlanDir
} from '../../src/pi-extensions/plan-utils.js'

test('checkPlanBashCommand: allows read-only commands and safe pipes', () => {
  const allowed = [
    'ls -la',
    'cat package.json',
    'rg "foo|bar" src',
    'rg "=>" src',
    "grep '->' src/index.ts",
    "awk '$1 > 0 { print $1 }' data.txt",
    'find src -name "*.ts" | sort | head -n 20',
    'git status',
    'git log --oneline -n 5',
    'git diff HEAD~1 | grep -n "export"',
    'git branch',
    'git branch -a',
    'git branch --show-current',
    'git remote',
    'git remote -v',
    'git remote show origin',
    'Get-ChildItem src',
    'Get-Content package.json',
    'Select-String -Path src -Pattern "foo"',
    'npm list --depth=0',
    'npm audit',
    'node --version',
    'sed -n "1,20p" src/index.ts',
    'sed -n "1,20p" src/write.ts',
    'sed -n "/e/p" src/index.ts',
    'cat C:/Users/zhoutongsheng/code/my-pi-acp/package.json',
    'ls C:\\Users\\zhoutongsheng\\code\\my-pi-acp',
    'Get-ChildItem "C:\\Users\\zhoutongsheng\\code\\my-pi-acp"',
    'rg "code" src',
    'rg "eval" src',
    'rg "rm" src',
    'git diff src/code/index.ts',
    'fd -e tsx src',
    'env'
  ]

  for (const cmd of allowed) {
    const res = checkPlanBashCommand(cmd)
    assert.equal(res.safe, true, `expected safe command: ${cmd} (${res.reason ?? ''})`)
  }
})

test('checkPlanBashCommand: blocks mutating, shell-chained, redirected, and unknown commands', () => {
  const blocked = [
    '',
    '   ',
    'echo hi > out.txt',
    'cat a.txt >> b.txt',
    'Get-ChildItem "C:\\foo\\" > evil.txt',
    'Get-ChildItem "C:\\foo\\" | Set-Content evil.txt',
    'ls; rm -rf tmp',
    'ls && npm test',
    'ls || echo fail',
    'cat <(node evil.js)',
    'echo `whoami`',
    'echo $(pwd)',
    'ls\nrm a.txt',
    'rm -rf dist',
    'env node evil.js',
    'git commit -m "msg"',
    'git checkout -b feat',
    'git branch new-feat',
    'git branch -d old-feat',
    'git branch -a -D main',
    'git branch --list --delete main',
    'git remote add origin https://example.com/repo.git',
    'git remote -v add origin https://example.com/repo.git',
    'git remote update',
    'git remote set-head origin main',
    'git remote set-branches origin main',
    'git diff --output=evil.txt',
    'npm install lodash',
    'npm audit fix',
    'find . -name "*.tmp" -delete',
    'find . -exec rm {} +',
    'find . -fprintf out.txt "%p\\n"',
    'find . -fprint out.txt',
    'find . -fls out.txt',
    'fd -e ts -x rm {}',
    'rg --pre sh foo src',
    'sort -o evil.txt package.json',
    'awk \'BEGIN { system("npm test") }\'',
    'awk \'BEGIN { "id" | getline x; print x }\'',
    'awk \'{ print $1 > "out.txt" }\'',
    'awk \'BEGIN { print "" | "node evil.js" }\'',
    'sed -i "s/a/b/" file.txt',
    "sed -n '1w evil.txt' package.json",
    "sed -n 'w evil.txt' package.json",
    "sed -n 's/.*/id/e' package.json",
    "sed -n 'e id' package.json",
    'node --version extra.js',
    'ls | xargs rm',
    'ls | xargs node evil.js',
    'Remove-Item foo',
    'Set-Content a.txt hi',
    'Get-ChildItem | Out-File out.txt',
    'custom-unknown-binary --flag'
  ]

  for (const cmd of blocked) {
    const res = checkPlanBashCommand(cmd)
    assert.equal(res.safe, false, `expected blocked command: ${cmd}`)
  }
})

test('resolvePlanDir and buildPlanFilePath: honor env overrides and sanitize session IDs', () => {
  const home = join(tmpdir(), 'pi-home-test')
  assert.equal(resolvePlanDir({}, home), join(home, '.pi', 'agent', 'plans'))
  assert.equal(
    resolvePlanDir({ PI_CODING_AGENT_DIR: join(home, 'custom-agent') }, home),
    join(home, 'custom-agent', 'plans')
  )
  assert.equal(
    resolvePlanDir(
      { PI_ACP_PLANS_DIR: join(home, 'override-plans'), PI_CODING_AGENT_DIR: join(home, 'ignored') },
      home
    ),
    join(home, 'override-plans')
  )

  const plansDir = join(home, 'plans')
  assert.equal(buildPlanFilePath('sess/01:ab*?', { plansDir }), join(plansDir, 'sess-01-ab.md'))
  assert.equal(buildPlanFilePath('  ', { plansDir, fallbackId: 'plan-fallback' }), join(plansDir, 'plan-fallback.md'))
})

test('isPlanFilePath: matches exact, @-prefixed, relative, ~, and case-insensitive Windows paths only', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'pi-acp-plan-path-'))
  try {
    const home = join(tempRoot, 'home')
    const cwd = join(tempRoot, 'workspace')
    const planDir = join(home, 'plans')
    mkdirSync(planDir, { recursive: true })
    mkdirSync(cwd, { recursive: true })
    const planFile = join(planDir, 'Session-1.md')
    writeFileSync(planFile, '# Plan\n', 'utf8')

    assert.equal(isPlanFilePath(planFile, planFile, cwd, { homeDir: home }), true)
    assert.equal(isPlanFilePath(`@${planFile}`, planFile, cwd, { homeDir: home }), true)
    assert.equal(isPlanFilePath('../home/plans/Session-1.md', planFile, cwd, { homeDir: home }), true)
    assert.equal(isPlanFilePath('~/plans/Session-1.md', planFile, cwd, { homeDir: home }), true)
    assert.equal(
      isPlanFilePath(planFile.toLowerCase(), planFile.toUpperCase(), cwd, { homeDir: home, platform: 'win32' }),
      true
    )

    assert.equal(isPlanFilePath('src/index.ts', planFile, cwd, { homeDir: home }), false)
    assert.equal(isPlanFilePath(join(planDir, 'other.md'), planFile, cwd, { homeDir: home }), false)
    assert.equal(isPlanFilePath('', planFile, cwd, { homeDir: home }), false)
  } finally {
    rmSync(tempRoot, { recursive: true, force: true })
  }
})

test('buildPlanModeReminder and buildBypassTransitionReminder: reflect plan file existence, density, and exit note', () => {
  const planFilePath = '/tmp/plans/s1.md'

  const fullNew = buildPlanModeReminder({ planFilePath, planExists: false })
  assert.match(fullNew, /\[PLAN MODE ACTIVE\]/)
  assert.match(fullNew, /No plan file exists yet/)
  assert.match(fullNew, /ask_user_question/)
  assert.match(fullNew, /exit_plan_mode/)

  const fullExisting = buildPlanModeReminder({ planFilePath, planExists: true })
  assert.match(fullExisting, /A plan file already exists/)

  const sparse = buildPlanModeReminder({ planFilePath, planExists: true, sparse: true })
  assert.match(sparse, /You are still in Plan mode/)
  assert.equal(sparse.length < fullExisting.length, true)

  const exitReminder = buildBypassTransitionReminder(planFilePath)
  assert.match(exitReminder, /\[PLAN MODE EXITED\]/)
  assert.match(exitReminder, /Bypass mode is active/)
  assert.match(exitReminder, /\/tmp\/plans\/s1\.md/)

  const askExitReminder = buildBypassTransitionReminder(planFilePath, 'ask')
  assert.match(askExitReminder, /\[PLAN MODE EXITED\]/)
  assert.match(askExitReminder, /Ask mode is active/)
  assert.match(askExitReminder, /with user confirmation/)
})

test('extractPlanSteps: extracts numbered and bulleted steps across English and Chinese headings', () => {
  const english = [
    'Draft Plan:',
    '1. Ignored earlier item',
    '',
    '## Context',
    'Read files first.',
    '',
    '## Steps',
    '1. **Update** `src/acp/agent.ts` to expose mode',
    '2. Add tests in test/unit/mode-bridge.test.ts',
    '3. - skip dash sub-item',
    '4. x',
    '',
    '## Verification',
    '1. Run npm test'
  ].join('\n')

  assert.deepEqual(extractPlanSteps(english), [
    'Update src/acp/agent.ts to expose mode',
    'Add tests in test/unit/mode-bridge.test.ts'
  ])

  const chinese = [
    '## 一、背景说明',
    '- 冬季气温较低',
    '',
    '## 二、每日行程：',
    '### Day 1：天安门与故宫',
    '- 上午：游览故宫博物院',
    '- 下午：景山公园看日落',
    '### Day 2：长城一日游',
    '1、清晨出发前往慕田峪长城',
    '2、晚上返回市区吃铜锅涮肉',
    '',
    '## 三、注意事项',
    '- 记得带羽绒服和暖宝宝'
  ].join('\n')

  assert.deepEqual(extractPlanSteps(chinese), [
    '上午：游览故宫博物院',
    '下午：景山公园看日落',
    '清晨出发前往慕田峪长城',
    '晚上返回市区吃铜锅涮肉'
  ])
})

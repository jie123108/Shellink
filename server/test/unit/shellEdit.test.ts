import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { commitEdit, shellEditScript } from '../../src/core/shellEdit.js'

let dir: string
let file: string
let tmp: string
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shellink-edit-'))
  tmp = path.join(dir, 'stage')
  file = path.join(dir, "file 'quoted'")
})
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

it.each([
  ['values[2]=data\n', '[', 'Z', 'valuesZ2]=data\n'],
  ['aXb a.b', 'a.b', 'Z', 'aXb Z'],
  ["é: '*[]&\\\n", "'*[]&\\", '中文', 'é: 中文\n'],
  ['xx xx\n', 'xx', 'Z', null],
  ['aaa\n', 'aa', 'X', null],
  ['old\nold\n', 'old', 'new', null],
  ['missing\n', 'abc', 'new', null],
])('edits literal text in %j', (input, old, next, expected) => {
  fs.writeFileSync(file, input, { mode: 0o750 })
  const result = spawnSync('/bin/sh', ['-c', shellEditScript(file, old, next, tmp) + commitEdit(file, tmp, 'COMMITTED')], { encoding: 'utf8' })
  expect(result.stdout).toContain(expected === null ? 'SP_EDIT:err:' : 'SP_EDIT:ok:1')
  expect(fs.readFileSync(file, 'utf8')).toBe(expected ?? input)
  expect(fs.statSync(file).mode & 0o777).toBe(0o750)
  expect(fs.readdirSync(dir)).toEqual([path.basename(file)])
})

it('leaves the original in place if rename fails', () => {
  fs.writeFileSync(file, 'old')
  const prepared = spawnSync('/bin/sh', ['-c', shellEditScript(file, 'old', 'new', tmp)], { encoding: 'utf8' })
  expect(prepared.stdout).toContain('SP_EDIT:ok')
  expect(fs.readFileSync(file, 'utf8')).toBe('old')
  const result = spawnSync('/bin/sh', ['-c', 'mv() { return 1; }\n' + commitEdit(file, tmp, 'COMMITTED')], { encoding: 'utf8' })
  expect(result.stdout).toContain('SP_MOVE_FAILED')
  fs.unlinkSync(tmp)
  expect(fs.readFileSync(file, 'utf8')).toBe('old')
  expect(fs.readdirSync(dir)).toHaveLength(1)
})

it('reports a missing file without exiting the caller', () => {
  const result = spawnSync('/bin/sh', ['-c', '(/bin/sh -s); echo alive'], { input: shellEditScript(file, 'a', 'b', tmp), encoding: 'utf8' })
  expect(result.stdout).toMatch(/SP_EDIT:err:missing:.*\nalive/)
})

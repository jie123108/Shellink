import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'
import { prepareUpload } from '../../src/core/FileTransfer.js'

it.each([
  ['false', false],
  ['printf "bad content" > "$t"', false],
  ['printf "new content" > "$t"', true],
])('checks upload before replacing: %s', (decode, ok) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-check-'))
  try {
    const dest = path.join(dir, "target '文件'")
    const tmp = path.join(dir, 'stage')
    fs.writeFileSync(dest, 'old content', { mode: 0o600 })
    const sha = createHash('sha256').update('new content').digest('hex')
    const check = prepareUpload(dest, tmp, path.join(dir, 'encoded'), decode, 11, sha)
    const result = spawnSync('/bin/sh', ['-c', check])
    expect(result.status === 0).toBe(ok)
    expect(fs.readFileSync(dest, 'utf8')).toBe('old content')
    if (ok) {
      expect(fs.readFileSync(tmp, 'utf8')).toBe('new content')
      expect(fs.statSync(tmp).mode & 0o777).toBe(0o600)
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

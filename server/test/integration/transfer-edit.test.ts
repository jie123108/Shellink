import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../../src/app.js'
import { TestClient, waitForState } from '../helpers/client.js'
import { resetDb } from '../helpers/resetDb.js'

describe('sessions transfer and edit', () => {
  let app: FastifyInstance
  let client: TestClient
  let sid: string

  beforeEach(async () => {
    resetDb()
    app = await buildApp({ logger: false, skipMarkStale: true })
    client = new TestClient({ kind: 'inject', app }, 'test-token')
    const profile = await client.createProfile({
      name: 'xfer-bash',
      connectType: 'command',
      command: "bash --norc --noprofile -c 'export PS1=\"$ \"; exec bash --norc --noprofile'",
      promptRegex: '[$#]\\s*$',
    })
    const session = await client.createSession((profile.json as { id: string }).id)
    sid = (session.json as { id: string }).id
    await waitForState(client, sid, ['WAITING_INPUT'], 20_000)
  })

  afterEach(async () => {
    if (sid) await client.closeSession(sid)
    resetDb()
    await app.close()
  })

  it('rejects overlapping duplicate matches without changing any original bytes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-overlap-'))
    const file = path.join(dir, 'original')
    const input = Buffer.from('\ufeffaaa\r\n')
    fs.writeFileSync(file, input)
    try {
      const edit = await client.edit(sid, file, [{ oldText: 'aa', newText: 'X' }])
      expect(edit.status, JSON.stringify(edit.json)).toBe(400)
      expect(JSON.stringify(edit.json)).toMatch(/unique/)
      expect(fs.readFileSync(file)).toEqual(input)
      expect(fs.readdirSync(dir)).toEqual(['original'])
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('upload download edit and remove record', async () => {
    const remotePath = `/tmp/sp-int-${crypto.randomBytes(3).toString('hex')}.txt`
    const size = async () => ((await client.exec(sid, 'stty size')).json as { output: string }).output.match(/\b\d+ \d+\b/)?.[0]
    const before = await size()
    expect(before).toBeTruthy()
    const payload = Buffer.from('alpha-content-line\n')
    const sha = crypto.createHash('sha256').update(payload).digest('hex')

    const up = await client.upload(sid, remotePath, payload, { sha256: sha })
    expect(up.status).toBe(200)
    expect((up.json as { ok: boolean }).ok).toBe(true)

    expect(await size()).toBe(before)
    const down = await client.download(sid, remotePath)
    expect(down.status).toBe(200)
    expect(down.body.toString()).toBe(payload.toString())

    const edit = await client.edit(sid, remotePath, [
      { oldText: 'alpha-content-line', newText: 'beta-content-line' },
    ])
    expect(edit.status, JSON.stringify(edit.json)).toBe(200)
    expect((edit.json as { replaced: number }).replaced).toBe(1)
    expect(fs.readFileSync(remotePath, 'utf8')).toBe('beta-content-line\n')
    expect(await size()).toBe(before)

    await client.exec(sid, `rm -f ${remotePath}`)

    const listRes = await app.inject({ method: 'GET', url: '/shellink/api/sessions' })
    expect(listRes.statusCode).toBe(200)

    const removed = await client.removeRecord(sid)
    expect(removed.status).toBe(200)
    sid = ''
  }, 90_000)

  it('uploads through an 80-column PTY with LocalPty-style no-op resize', async () => {
    const remotePath = `/tmp/sp-pty80-${crypto.randomBytes(3).toString('hex')}.txt`
    // payload > 4KB so encoded stream spans multiple writes and would wrap on a narrow PTY
    const payload = Buffer.alloc(6_000, 'a')
    const sha = crypto.createHash('sha256').update(payload).digest('hex')

    const up = await client.upload(sid, remotePath, payload, { sha256: sha })
    expect(up.status).toBe(200)
    expect((up.json as { ok: boolean }).ok).toBe(true)

    const cat = await client.exec(sid, `wc -c < ${remotePath} | tr -d ' '`)
    expect((cat.json as { output: string }).output).toContain(String(payload.length))
    await client.exec(sid, `rm -f ${remotePath}`)
  }, 90_000)

  it('rejects transfer when MANUAL', async () => {
    await client.setMode(sid, 'MANUAL')
    const down = await client.download(sid, '/tmp/x')
    expect(down.status).toBe(409)
  })

  it('upload/download/edit --detach jobs settle via exec-status', async () => {
    const remotePath = `/tmp/sp-detach-${crypto.randomBytes(3).toString('hex')}.txt`
    const payload = Buffer.from('detach-upload-payload\n')
    const localOut = path.join(os.tmpdir(), `shellink-detach-${crypto.randomBytes(3).toString('hex')}.txt`)

    const up = await client.uploadStart(sid, remotePath, payload)
    expect(up.status).toBe(200)
    const upJobId = (up.json as { id: string }).id
    expect(upJobId).toBeTruthy()

    let done = false
    const upDeadline = Date.now() + 30_000
    while (!done && Date.now() < upDeadline) {
      const st = await client.execStatus(sid, upJobId, 0, 2000)
      done = Boolean((st.json as { done?: boolean }).done)
    }
    expect(done).toBe(true)
    const upFinal = await client.execStatus(sid, upJobId, 0, 0)
    expect((upFinal.json as { job: { status: string } }).job.status).toBe('DONE')

    const down = await client.downloadStart(sid, remotePath, localOut)
    expect(down.status).toBe(200)
    const downJobId = (down.json as { id: string }).id
    done = false
    const downDeadline = Date.now() + 30_000
    while (!done && Date.now() < downDeadline) {
      const st = await client.execStatus(sid, downJobId, 0, 2000)
      done = Boolean((st.json as { done?: boolean }).done)
    }
    expect(done).toBe(true)
    expect(fs.readFileSync(localOut, 'utf8')).toBe(payload.toString())
    fs.rmSync(localOut, { force: true })

    const edit = await client.editStart(sid, remotePath, [
      { oldText: 'detach-upload-payload', newText: 'detach-edited-payload' },
    ])
    expect(edit.status).toBe(200)
    const editJobId = (edit.json as { id: string }).id
    done = false
    const editDeadline = Date.now() + 30_000
    while (!done && Date.now() < editDeadline) {
      const st = await client.execStatus(sid, editJobId, 0, 2000)
      done = Boolean((st.json as { done?: boolean }).done)
    }
    expect(done).toBe(true)
    const editFinal = await client.execStatus(sid, editJobId, 0, 0)
    expect((editFinal.json as { job: { status: string } }).job.status).toBe('DONE')
    expect(fs.readFileSync(remotePath, 'utf8')).toContain('detach-edited-payload')

    await client.exec(sid, `rm -f ${remotePath}`)
  }, 90_000)
})

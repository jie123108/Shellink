import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FastifyInstance } from 'fastify'
import { buildApp } from '../../src/app.js'
import { db, schema } from '../../src/db/index.js'
import { resetDb } from '../helpers/resetDb.js'

describe('history review pages', () => {
  let app: FastifyInstance
  const url = '/shellink/api/sessions/case/history'
  const get = (suffix = '') => app.inject({ method: 'GET', url: url + suffix, headers: { authorization: 'Bearer test-token' } })
  const append = (seq: number, dataRaw: string, internal = 0, direction: 'input' | 'output' = 'output') => {
    db.insert(schema.historyChunks).values({
      sessionId: 'case', seq, direction, dataRaw, dataPlain: '', internal, createdAt: seq,
    }).run()
  }

  beforeEach(async () => {
    resetDb()
    app = await buildApp({ logger: false, skipMarkStale: true })
    db.insert(schema.sessions).values({
      id: 'case', profileId: 'test', profileName: 'test', target: 'test', state: 'DISCONNECTED',
      cols: 80, rows: 24, createdAt: 1, closedAt: 4,
    }).run()
  })

  afterEach(async () => { await app.close(); resetDb() })

  it('pages backwards over output with a fixed end and keeps the forward cursor contract', async () => {
    expect((await get('/page')).json()).toEqual({ snapshot: 0, before: null, text: '' })
    append(1, 'one')
    append(2, 'input', 0, 'input')
    append(3, 'transport', 1)
    append(5, 'five')
    append(6, 'six')
    expect((await get('/page?limit=2')).json()).toEqual({ snapshot: 6, before: 5, text: 'fivesix' })
    append(7, 'seven')
    const older = (await get('/page?snapshot=6&before=5&limit=2')).json()
    expect(older).toMatchObject({ snapshot: 6, before: null })
    expect(older.text).toContain('one')
    expect(older.text).toContain('hidden 1')
    expect(older.text).not.toMatch(/input|transport|five|seven/)
    expect((await get('/page?snapshot=6&limit=2')).json().text).toBe('fivesix')
    expect((await get('/page?limit=2')).json().text).toBe('sixseven')
    expect((await get('?since=5&limit=2')).json()).toEqual({ cursor: 7, text: 'sixseven' })
  })

  it('limits large output by bytes, makes progress on a large chunk and validates parameters', async () => {
    append(1, 'old')
    append(2, '多'.repeat(100_000))
    append(3, 'new')
    expect((await get('/page')).json()).toEqual({ snapshot: 3, before: 3, text: 'new' })
    expect((await get('/page?before=3')).json()).toMatchObject({ before: 2, text: '多'.repeat(100_000) })
    expect((await get('/page?before=2')).json()).toMatchObject({ before: null, text: 'old' })
    for (const q of ['limit=0', 'limit=501', 'before=-1', 'snapshot=bad', 'limit=2.5']) {
      expect((await get('/page?' + q)).statusCode).toBe(400)
    }
  })
})

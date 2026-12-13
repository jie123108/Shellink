import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useTabsStore } from '../src/stores/tabs'

beforeEach(() => setActivePinia(createPinia()))
afterEach(() => vi.unstubAllGlobals())

it('restores only known tabs in saved order and keeps the current URL active', () => {
  const setItem = vi.fn()
  vi.stubGlobal('sessionStorage', { getItem: () => '["b","missing","a","a",1]', setItem })
  const tabs = useTabsStore()
  tabs.open('a')
  expect(setItem).not.toHaveBeenCalled()
  tabs.sync([{ id: 'a', profileName: 'shared' }, { id: 'b', profileName: 'shared' }])
  expect(tabs.activeId).toBe('a')
  expect(tabs.labels.map(t => t.suffix)).toEqual(['b', 'a'])
  expect(setItem).toHaveBeenCalledWith('shellink_terminal_tabs', '["b","a"]')
  expect(tabs.close('a')).toBe('b')
  expect(tabs.labels[0]?.suffix).toBe('')
  expect(setItem).toHaveBeenLastCalledWith('shellink_terminal_tabs', '["b"]')
})

it('keeps a newly created tab even if the first list predates it', () => {
  vi.stubGlobal('sessionStorage', { getItem: () => 'bad data', setItem: () => { throw new Error('storage disabled') } })
  const tabs = useTabsStore()
  tabs.open('fresh')
  tabs.sync([])
  tabs.sync([{ id: 'fresh', profileName: 'test' }])
  expect(tabs.tabs).toEqual([{ id: 'fresh', title: 'test' }])
  expect(tabs.activeId).toBe('fresh')
})

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import {
  decodeKittyPrintable,
  isKeyRelease,
  Loader,
  matchesKey,
  ProcessTerminal,
  sliceByColumn,
  TUI,
  truncateToWidth,
  visibleWidth,
  type Component,
  type OverlayHandle,
} from '@earendil-works/pi-tui'
import xtermHeadless from '@xterm/headless'
import type { Terminal as TerminalType } from '@xterm/headless'
import type { RpcEvent } from '@shellink/protocol'
import { SocketClient } from './SocketClient.js'
import { resolveCliLocale, t, type CliLocale } from './i18n.js'
import { formatSessionStartedAt } from './time.js'
import {
  accent,
  bold,
  borderBottom,
  borderRow,
  borderTop,
  borderedPanel,
  columnWidths,
  dim,
  formatColumns,
  inverse,
  padEndVisible,
  red,
  sectionRule,
  selected,
  sessionStateTone,
  styleByTone,
  underline,
  yellow,
} from './tui-theme.js'

const HeadlessTerminal = xtermHeadless.Terminal

interface TerminalDimensions { cols: number; rows: number }

let detectedTerminalSize: TerminalDimensions | null = null
let detectedTerminalSizeAt = 0

function readTerminalDimensions(): TerminalDimensions {
  try {
    const ttyFd = fs.openSync('/dev/tty', 'r')
    try {
      const output = execFileSync('/bin/stty', ['size'], {
        stdio: [ttyFd, 'pipe', 'ignore'],
        encoding: 'utf8',
      }).trim().split(/\s+/).map(Number)
      if (output.length === 2 && output.every((value) => Number.isInteger(value) && value > 0)) {
        return { rows: output[0]!, cols: output[1]! }
      }
    } finally {
      fs.closeSync(ttyFd)
    }
  } catch {
    // Fall through when there is no controlling terminal, for example on Windows.
  }

  const stdoutCols = Number(process.stdout.columns)
  const stdoutRows = Number(process.stdout.rows)
  if (Number.isInteger(stdoutCols) && stdoutCols >= 20 && Number.isInteger(stdoutRows) && stdoutRows >= 5) {
    return { cols: stdoutCols, rows: stdoutRows }
  }

  const envCols = Number(process.env.COLUMNS)
  const envRows = Number(process.env.LINES)
  if (Number.isInteger(envCols) && envCols >= 20 && Number.isInteger(envRows) && envRows >= 5) {
    return { cols: envCols, rows: envRows }
  }
  return { cols: 80, rows: 24 }
}

function terminalDimensions(): TerminalDimensions {
  const now = Date.now()
  if (!detectedTerminalSize || now - detectedTerminalSizeAt > 500) {
    detectedTerminalSize = readTerminalDimensions()
    detectedTerminalSizeAt = now
  }
  return detectedTerminalSize
}

function currentTerminalSize(width = terminalDimensions().cols): { cols: number; rows: number } {
  const dimensions = terminalDimensions()
  return {
    cols: Math.max(20, Math.min(500, width)),
    rows: Math.max(5, Math.min(200, dimensions.rows - 3)),
  }
}

/** pi-tui also falls back to 80x24 when Bun does not expose stdout dimensions. */
class ShellinkProcessTerminal extends ProcessTerminal {
  override get columns(): number { return terminalDimensions().cols }
  override get rows(): number { return terminalDimensions().rows }
  override start(onInput: (data: string) => void, onResize: () => void): void {
    super.start(onInput, () => {
      detectedTerminalSize = null
      onResize()
    })
  }
}

function paletteCode(value: number, background: boolean): string {
  if (value < 8) return String((background ? 40 : 30) + value)
  if (value < 16) return String((background ? 100 : 90) + value - 8)
  return `${background ? 48 : 38};5;${value}`
}

export function renderTerminalLine(terminal: TerminalType, absoluteRow: number, width: number, cursor: boolean): string {
  const line = terminal.buffer.active.getLine(absoluteRow)
  if (!line) return ''
  let result = ''
  for (let column = 0; column < Math.min(width, terminal.cols); column++) {
    const cell = line.getCell(column)
    if (!cell || cell.getWidth() === 0) continue
    const codes: string[] = []
    if (cell.isBold()) codes.push('1')
    if (cell.isDim()) codes.push('2')
    if (cell.isItalic()) codes.push('3')
    if (cell.isUnderline()) codes.push('4')
    if (cell.isInverse() || (cursor && column === terminal.buffer.active.cursorX)) codes.push('7')
    if (cell.isFgPalette()) codes.push(paletteCode(cell.getFgColor(), false))
    else if (cell.isFgRGB()) { const color = cell.getFgColor(); codes.push(`38;2;${color >> 16};${(color >> 8) & 255};${color & 255}`) }
    if (cell.isBgPalette()) codes.push(paletteCode(cell.getBgColor(), true))
    else if (cell.isBgRGB()) { const color = cell.getBgColor(); codes.push(`48;2;${color >> 16};${(color >> 8) & 255};${color & 255}`) }
    const char = cell.isInvisible() ? ' ' : (cell.getChars() || ' ')
    result += codes.length ? `\x1b[${codes.join(';')}m${char}\x1b[0m` : char
  }
  return result.replace(/ +$/, '')
}

type MessageKind = 'info' | 'error'

class HelpOverlay implements Component {
  constructor(
    private readonly locale: CliLocale,
    private readonly onClose: () => void,
  ) {}

  invalidate(): void {}

  render(width: number): string[] {
    const panelWidth = Math.min(width, 56)
    const body = t(this.locale, 'helpBody').split('\n')
    const content = [
      dim(t(this.locale, 'helpClose')),
      '',
      ...body,
    ]
    return borderedPanel(panelWidth, content, t(this.locale, 'helpTitle'))
  }

  handleInput(data: string): void {
    if (
      matchesKey(data, '?') ||
      matchesKey(data, 'q') ||
      matchesKey(data, 'escape') ||
      matchesKey(data, 'ctrl+c') ||
      matchesKey(data, 'enter')
    ) {
      this.onClose()
    }
  }
}

/** Plain text for search / letter bindings under kitty CSI-u (e.g. `\x1b[97u` → `a`). */
function printableInput(data: string): string {
  const kitty = decodeKittyPrintable(data)
  if (kitty !== undefined) return kitty
  if ([...data].some((ch) => {
    const code = ch.charCodeAt(0)
    return code < 32 || code === 0x7f || (code >= 0x80 && code <= 0x9f)
  })) {
    return ''
  }
  return data
}

function abbreviate(value: string, width: number): string {
  const size = visibleWidth(value)
  if (size <= width) return value
  if (width < 6) return truncateToWidth(value, width, '')
  const tail = Math.floor((width - 1) / 2)
  return sliceByColumn(value, 0, width - tail - 1, true) + '…' + sliceByColumn(value, size - tail, tail, true)
}

export class Dashboard implements Component {
  private compact = false
  private view: 'sessions' | 'profiles' = 'sessions'
  private allItems: Array<Record<string, any>> = []
  private items: Array<Record<string, any>> = []
  private activeTotal = 0
  private activeMatches = 0
  private table: { rows: string[][]; widths: number[] } | undefined
  private selected = 0
  private viewportStart = 0
  private loading = false
  private refreshVersion = 0
  private message = ''
  private messageKind: MessageKind = 'info'
  private searchMode = false
  private searchQuery = ''
  private searchDraft = ''
  private searchBefore = ''
  private helpOverlay: OverlayHandle | null = null
  private loader: Loader | null = null
  private loaderOverlay: OverlayHandle | null = null
  onOpenSession?: (id: string) => void
  private creating = false
  private viewVersion = 0
  onOpenProfile?: (id: string) => Promise<string> | void
  onQuit?: () => void

  constructor(
    private readonly client: SocketClient,
    private readonly rerender: () => void,
    private readonly locale: CliLocale = resolveCliLocale(),
    private readonly tui?: TUI,
  ) {}

  invalidate(): void {}

  async refresh(): Promise<void> {
    const version = ++this.refreshVersion
    this.loading = true
    this.message = ''
    this.startLoader()
    this.rerender()
    try {
      const items = await this.client.request<Array<Record<string, any>>>(this.view === 'sessions' ? 'sessions.list' : 'profiles.list')
      if (version !== this.refreshVersion) return
      const id = this.items[this.selected]?.id
      this.allItems = items ?? []
      this.activeTotal = this.view === 'sessions' ? this.allItems.filter(item => item.active === true).length : 0
      this.applySearch(this.searchMode ? this.searchDraft : this.searchQuery, false)
      const same = id == null ? -1 : this.items.findIndex(item => item.id === id)
      this.selected = same >= 0 ? same : Math.min(this.selected, Math.max(0, this.items.length - 1))
      this.keepSelectionVisible()
    } catch (error) {
      if (version !== this.refreshVersion) return
      this.resetItems()
      this.selected = 0
      this.viewportStart = 0
      this.setMessage(error instanceof Error ? error.message : String(error), 'error')
    } finally {
      if (version === this.refreshVersion) {
        this.loading = false
        this.stopLoader()
        this.rerender()
      }
    }
  }

  setMessage(message: string, kind: MessageKind = 'info'): void {
    this.message = message
    this.messageKind = kind
    this.rerender()
  }

  async reconnect(): Promise<void> {
    await this.refresh()
  }

  render(width: number): string[] {
    this.compact = width < 78
    this.keepSelectionVisible()
    const header = this.renderHeader(width)
    const footer = this.renderFooter(width)
    const body: string[] = []

    if (this.message) {
      const styled = this.messageKind === 'error'
        ? red(truncateToWidth(t(this.locale, 'error', { message: this.message }), width))
        : yellow(truncateToWidth(this.message, width))
      body.push(styled)
    }

    if (this.searchMode) {
      body.push(truncateToWidth(accent(`/${this.searchDraft}`) + inverse(' '), width))
    } else if (this.searchQuery) {
      body.push(dim(truncateToWidth(t(this.locale, 'search', { query: this.searchQuery }), width)))
    }

    if (this.loading && !this.loaderOverlay) {
      body.push(dim(truncateToWidth(t(this.locale, 'loading'), width)))
      return this.fillViewport([...header, ...body, ...footer])
    }

    if (this.view === 'profiles' && this.items.length > 0) {
      const item = this.items[this.selected]!
      const target = item.connectType === 'command'
        ? t(this.locale, 'command', { command: item.command ?? '' })
        : t(this.locale, 'host', { host: `${item.username ? `${item.username}@` : ''}${item.host ?? ''}:${item.port ?? 22}` })
      body.push(dim(truncateToWidth(target, width)))
    }

    if (this.items.length === 0 && !this.loading) {
      body.push('')
      if (this.allItems.length > 0) {
        body.push(yellow(truncateToWidth(t(this.locale, 'noMatches'), width)))
      } else {
        body.push(dim(truncateToWidth(
          this.view === 'sessions' ? t(this.locale, 'noSessions') : t(this.locale, 'noProfiles'),
          width,
        )))
      }
      return this.fillViewport([...header, ...body, ...footer])
    }

    body.push('')
    body.push(...this.renderList(width))
    return this.fillViewport([...header, ...body, ...footer])
  }

  /** pi-tui's first paint does not clear the screen; short output sticks to the cursor (often bottom). */
  private fillViewport(lines: string[]): string[] {
    const rows = terminalDimensions().rows
    if (lines.length >= rows) return lines
    // Keep footer at the bottom by inserting blank lines before the last footer panel (3 lines).
    const footerHeight = 3
    const head = lines.slice(0, -footerHeight)
    const foot = lines.slice(-footerHeight)
    const pad = Math.max(0, rows - lines.length)
    return [...head, ...Array.from({ length: pad }, () => ''), ...foot]
  }

  private renderHeader(width: number): string[] {
    const sessions = t(this.locale, 'sessions')
    const profiles = t(this.locale, 'profiles')
    const tabSessions = this.view === 'sessions' ? underline(bold(`1 ${sessions}`)) : dim(`1 ${sessions}`)
    const tabProfiles = this.view === 'profiles' ? underline(bold(`2 ${profiles}`)) : dim(`2 ${profiles}`)
    const tabs = `${tabSessions}    ${tabProfiles}`

    let right = ''
    if (this.items.length > 0) {
      right = t(this.locale, 'position', { current: this.selected + 1, total: this.items.length })
      if (this.searchQuery || this.searchMode) {
        right += t(this.locale, 'total', { count: this.allItems.length })
      }
    }

    const titleRight = this.view === 'sessions' && this.allItems.length > 0
      ? t(this.locale, 'summary', {
        active: this.activeTotal,
        closed: this.allItems.length - this.activeTotal,
      })
      : ''

    const inner = Math.max(0, width - 4)
    const leftPlain = `1 ${sessions}    2 ${profiles}`
    const space = Math.max(1, inner - visibleWidth(leftPlain) - visibleWidth(right))
    const tabLine = right ? `${tabs}${' '.repeat(space)}${dim(right)}` : tabs

    return [
      borderTop(width, 'Shellink', titleRight),
      borderRow(width, tabLine),
      borderBottom(width),
    ]
  }

  private renderFooter(width: number): string[] {
    const action = this.view === 'sessions' ? t(this.locale, 'openTerminal') : t(this.locale, 'createAndOpen')
    const controls = t(this.locale, 'controls', { action })
    const short = t(this.locale, 'controlsShort', { action })
    const compact = t(this.locale, this.view === 'sessions' ? 'compactOpen' : 'compactCreate')
    const text = [controls, short, compact].find(s => visibleWidth(s) <= width - 4) ?? 'Enter  /  ?  q'
    return borderedPanel(width, [dim(text)])
  }

  // Rows and natural widths depend on the filtered data. Only the fit to the
  // current terminal width changes on resize. Compact sessions skip this pass.
  private formattedTable() {
    if (!this.table) {
      const sessions = this.view === 'sessions'
      const rows = this.items.map(item => sessions
        ? this.sessionCells(item)
        : [String(item.name ?? ''), item.connectType === 'command' ? 'COMMAND' : 'SSH'])
      this.table = { rows, widths: columnWidths(rows, sessions ? [8, 8, 4, 8, 8, 11] : [12, 7]) }
    }
    return this.table
  }

  private renderList(width: number): string[] {
    const lines: string[] = []
    const end = Math.min(this.items.length, this.viewportStart + this.visibleCount())

    if (this.view === 'sessions') {
      const table = this.compact ? undefined : this.formattedTable()
      const widths = table?.widths.slice() ?? []
      if (table) {
        // Allow four columns for the marker and two between cells.
        const total = 4 + widths.reduce((sum, value) => sum + value, 0) + (widths.length - 1) * 2
        const overflow = Math.max(0, total - width)
        const spareTarget = Math.max(0, widths[4]! - 6)
        widths[4]! -= Math.min(overflow, spareTarget)
        widths[3] = Math.max(8, widths[3]! - Math.max(0, overflow - spareTarget))
      }

      let previousSessionGroup: boolean | undefined
      const activeCount = this.activeMatches
      const closedCount = this.items.length - activeCount

      for (let index = this.viewportStart; index < end; index++) {
        const item = this.items[index]!
        const isActive = item.active === true
        if (isActive !== previousSessionGroup) {
          const title = t(this.locale, isActive ? 'active' : 'closed')
          const count = isActive ? activeCount : closedCount
          lines.push(sectionRule(width, `${title} (${count})`))
          previousSessionGroup = isActive
        }
        const marker = isActive ? '●' : '○'
        const prefix = index === this.selected ? `❯ ${marker} ` : `  ${marker} `
        const tone = sessionStateTone(typeof item.state === 'string' ? item.state : undefined, isActive)
        const rowText = table
          ? truncateToWidth(prefix + formatColumns(table.rows[index]!, widths), width)
          : prefix + this.compactSession(item, width - visibleWidth(prefix))
        const styled = styleByTone(rowText, tone)
        lines.push(index === this.selected ? selected(padEndVisible(rowText, width)) : styled)
        if (this.compact && index === this.selected) {
          const detail = [item.mode, item.target].filter(Boolean).join(' · ')
          lines.push(dim('    ' + abbreviate(detail, Math.max(0, width - 4))))
        }
      }
      return lines
    }

    const { rows, widths: natural } = this.formattedTable()
    const widths = natural.slice()
    widths[0] = Math.min(widths[0]!, Math.max(0, width - 11))
    for (let index = this.viewportStart; index < end; index++) {
      const item = this.items[index]!
      const prefix = index === this.selected ? '❯ ' : '  '
      const rowText = truncateToWidth(prefix + formatColumns([abbreviate(String(item.name ?? ''), widths[0]!), rows[index]![1]!], widths), width)
      lines.push(index === this.selected ? selected(padEndVisible(rowText, width)) : rowText)
    }
    return lines
  }

  private compactSession(item: Record<string, any>, available: number): string {
    const idWidth = available < 26 ? 5 : 8
    const stateWidth = available < 26 ? 4 : 7
    const nameWidth = Math.max(0, available - idWidth - stateWidth - 2)
    const state = item.active !== true ? ''
      : item.state === 'WAITING_INPUT' ? 'WAIT'
      : item.state === 'OUTPUTTING' ? 'BUSY'
      : item.state === 'CONNECTING' ? 'CONN'
      : String(item.state ?? '')
    return [
      padEndVisible(abbreviate(String(item.profileName ?? ''), nameWidth), nameWidth),
      padEndVisible(String(item.id ?? ''), idWidth),
      padEndVisible(state, stateWidth),
    ].join(' ')
  }

  private sessionCells(item: Record<string, any>): string[] {
    const isActive = item.active === true
    const startedAt = typeof item.createdAt === 'number' ? formatSessionStartedAt(item.createdAt) : ''
    return [
      String(item.id ?? ''),
      isActive ? String(item.state ?? '') : '',
      String(item.mode ?? ''),
      String(item.profileName ?? ''),
      String(item.target ?? ''),
      startedAt,
    ]
  }

  handleInput(data: string): void {
    if (isKeyRelease(data)) return
    if (this.searchMode) { this.handleSearchInput(data); return }
    // Prefer matchesKey so kitty CSI-u / modifyOtherKeys encodings work the same
    // as legacy bytes (e.g. `\x1b[113u` for `q`, `\x1b[93;5u` for Ctrl+]).
    if (matchesKey(data, '?')) { this.toggleHelp(); return }
    if (matchesKey(data, '/')) { this.beginSearch(); return }
    if (matchesKey(data, 'q') || matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.viewVersion++
      return this.onQuit?.()
    }
    if (matchesKey(data, 'tab')) { this.switchView(this.view === 'sessions' ? 'profiles' : 'sessions'); return }
    if (matchesKey(data, '1')) { this.switchView('sessions'); return }
    if (matchesKey(data, '2')) { this.switchView('profiles'); return }
    if (matchesKey(data, 'h') || matchesKey(data, 'left')) { this.switchView('sessions'); return }
    if (matchesKey(data, 'l') || matchesKey(data, 'right')) { this.switchView('profiles'); return }
    if (matchesKey(data, 'r')) { void this.refresh(); return }
    if (this.loading || this.items.length === 0) { this.rerender(); return }
    if (matchesKey(data, 'j') || matchesKey(data, 'down')) this.moveSelection(1)
    else if (matchesKey(data, 'k') || matchesKey(data, 'up')) this.moveSelection(-1)
    else if (matchesKey(data, 'pageUp')) this.selected = Math.max(0, this.selected - this.visibleCount())
    else if (matchesKey(data, 'pageDown')) this.selected = Math.min(this.items.length - 1, this.selected + this.visibleCount())
    else if (matchesKey(data, 'g') || matchesKey(data, 'home')) this.selected = 0
    else if (matchesKey(data, 'shift+g') || matchesKey(data, 'end')) this.selected = this.items.length - 1
    else if (matchesKey(data, 'enter')) {
      const id = this.items[this.selected]?.id
      if (typeof id === 'string') {
        if (this.view === 'sessions') this.onOpenSession?.(id)
        else void this.createSession(id)
      }
    }
    this.keepSelectionVisible()
    this.rerender()
  }

  private async createSession(id: string): Promise<void> {
    if (this.creating || !this.onOpenProfile) return
    this.creating = true
    const version = this.viewVersion
    this.setMessage(t(this.locale, 'creatingSession'))
    try {
      const sessionId = await this.onOpenProfile(id)
      if (sessionId && version === this.viewVersion) this.onOpenSession?.(sessionId)
    } catch (error) {
      if (version === this.viewVersion) this.setMessage(
        t(this.locale, 'createSessionFailed', { message: error instanceof Error ? error.message : String(error) }),
        'error',
      )
    } finally {
      this.creating = false
      if (this.messageKind === 'info' && version === this.viewVersion) this.setMessage('')
    }
  }

  private closeHelp(): void {
    this.helpOverlay?.hide()
    this.helpOverlay = null
  }

  private toggleHelp(): void {
    if (!this.tui) return
    if (this.helpOverlay) {
      this.closeHelp()
      this.rerender()
      return
    }
    const overlay = new HelpOverlay(this.locale, () => {
      this.closeHelp()
      this.rerender()
    })
    this.helpOverlay = this.tui.showOverlay(overlay, {
      anchor: 'center',
      width: Math.min(56, terminalDimensions().cols - 4),
      maxHeight: '80%',
      margin: 1,
    })
  }

  private startLoader(): void {
    if (!this.tui || this.loader) return
    this.loader = new Loader(this.tui, accent, dim, t(this.locale, 'loading'))
    this.loaderOverlay = this.tui.showOverlay(this.loader, {
      anchor: 'center',
      nonCapturing: true,
      width: 28,
    })
  }

  private stopLoader(): void {
    this.loader?.stop()
    this.loaderOverlay?.hide()
    this.loader = null
    this.loaderOverlay = null
  }

  private resetItems(): void {
    this.allItems = []
    this.items = []
    this.activeTotal = 0
    this.activeMatches = 0
    this.table = undefined
  }

  private switchView(view: 'sessions' | 'profiles'): void {
    if (this.view === view && !this.loading) return
    this.viewVersion++
    this.view = view
    this.resetItems()
    this.selected = 0
    this.viewportStart = 0
    this.searchMode = false
    this.searchQuery = ''
    this.searchDraft = ''
    void this.refresh()
  }

  private visibleCount(): number {
    const searchRows = this.searchMode || this.searchQuery ? 1 : 0
    const sessionGroupRows = this.view === 'sessions'
      ? Number(this.activeMatches > 0) + Number(this.items.length > this.activeMatches)
      : 0
    const messageRows = this.message ? 1 : 0
    const detailRows = (this.view === 'profiles' || this.compact) && this.items.length > 0 ? 1 : 0
    // header(3) + footer(3) + blank + optional chrome
    const chromeRows = 3 + 3 + 1 + searchRows + sessionGroupRows + messageRows + detailRows
    return Math.max(1, terminalDimensions().rows - chromeRows)
  }

  private beginSearch(): void {
    this.searchMode = true
    this.searchBefore = this.searchQuery
    this.searchDraft = ''
    this.message = ''
    this.applySearch(this.searchDraft)
  }

  private handleSearchInput(data: string): void {
    const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(data)
    if (pasted) {
      const text = pasted[1]!.replace(/[\r\n\t]+/g, ' ').replace(/[\x00-\x1f\x7f-\x9f]/g, '')
      this.searchDraft += text
      this.applySearch(this.searchDraft)
      return
    }
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.cancelSearch()
      return
    }
    if (this.items.length > 0) {
      let navigated = true
      if (matchesKey(data, 'down') || matchesKey(data, 'ctrl+n')) this.moveSelection(1)
      else if (matchesKey(data, 'up') || matchesKey(data, 'ctrl+p')) this.moveSelection(-1)
      else if (matchesKey(data, 'pageUp')) this.selected = Math.max(0, this.selected - this.visibleCount())
      else if (matchesKey(data, 'pageDown')) this.selected = Math.min(this.items.length - 1, this.selected + this.visibleCount())
      else if (matchesKey(data, 'home')) this.selected = 0
      else if (matchesKey(data, 'end')) this.selected = this.items.length - 1
      else navigated = false
      if (navigated) {
        this.keepSelectionVisible()
        this.rerender()
        return
      }
    }
    if (matchesKey(data, 'enter')) {
      this.searchMode = false
      this.searchQuery = this.searchDraft
      this.applySearch(this.searchQuery, false)
      return
    }
    if (matchesKey(data, 'backspace')) {
      if (!this.searchDraft) {
        this.cancelSearch()
        return
      }
      this.searchDraft = Array.from(this.searchDraft).slice(0, -1).join('')
    } else if (matchesKey(data, 'ctrl+u')) {
      this.searchDraft = ''
    } else {
      // Decode kitty CSI-u printables before the control-char filter; otherwise
      // `\x1b[97u` is rejected (contains ESC) or swallowed as an unknown CSI.
      const printable = printableInput(data)
      if (!printable) return
      this.searchDraft += printable
    }
    this.applySearch(this.searchDraft)
  }

  private cancelSearch(): void {
    this.searchMode = false
    this.searchQuery = this.searchBefore
    this.searchDraft = this.searchQuery
    this.applySearch(this.searchQuery)
  }

  private applySearch(query: string, resetSelection = true): void {
    const needle = query.toLocaleLowerCase()
    this.items = needle
      ? this.allItems.filter((item) => this.searchableText(item).toLocaleLowerCase().includes(needle))
      : [...this.allItems]
    this.table = undefined
    this.activeMatches = needle ? this.items.filter(item => item.active === true).length : this.activeTotal
    if (this.view === 'sessions') {
      this.items.sort((left, right) => Number(right.active === true) - Number(left.active === true))
    }
    if (resetSelection) {
      this.selected = 0
      this.viewportStart = 0
    }
    this.keepSelectionVisible()
    this.rerender()
  }

  private searchableText(item: Record<string, any>): string {
    if (this.view === 'sessions') {
      return [item.id, item.state, item.mode, item.profileName, item.target].filter(Boolean).join(' ')
    }
    return [item.name, item.connectType, item.command, item.username, item.host, item.port].filter((value) => value !== undefined && value !== null).join(' ')
  }

  /** Move selection by delta with wrap-around (last → first, first → last). */
  private moveSelection(delta: number): void {
    const count = this.items.length
    if (count === 0) return
    this.selected = ((this.selected + delta) % count + count) % count
  }

  private keepSelectionVisible(): void {
    if (this.items.length === 0) { this.viewportStart = 0; return }
    const count = this.visibleCount()
    if (this.selected < this.viewportStart) this.viewportStart = this.selected
    else if (this.selected >= this.viewportStart + count) this.viewportStart = this.selected - count + 1
    this.viewportStart = Math.max(0, Math.min(this.viewportStart, Math.max(0, this.items.length - count)))
  }
}

export class TerminalScreen implements Component {
  private readonly terminal = new HeadlessTerminal({ ...currentTerminalSize(), scrollback: 10_000, allowProposedApi: true })
  private manual = false
  private connection: 'offline' | 'live' | 'replay' = 'offline'
  private disposed = false
  private generation = 0
  private modeChange: Promise<void> | null = null
  private modeError = ''
  private tookControl = false
  private remoteCols = 0
  private remoteRows = 0
  private subscription: Awaited<ReturnType<SocketClient['subscribe']>> | null = null
  onExit?: () => void

  constructor(
    private readonly client: SocketClient,
    private readonly sessionId: string,
    private readonly rerender: () => void,
    private readonly locale: CliLocale,
    private readonly tui?: TUI,
  ) {}

  invalidate(): void {}

  async start(): Promise<void> {
    const generation = ++this.generation
    const pending: RpcEvent[] = []
    let initialized = false
    const subscription = await this.client.subscribe({ sessionId: this.sessionId, replay: true }, event => {
      if (generation !== this.generation || this.disposed) return
      if (initialized) this.onEvent(event)
      else pending.push(event)
    })
    if (this.disposed || generation !== this.generation) {
      await subscription.unsubscribe().catch(() => {})
      return
    }
    this.subscription = subscription
    const initial = subscription.initial as { state?: { mode?: string; active?: boolean; state?: string }; replay?: string }
    this.connection = initial.state?.active === false || initial.state?.state === 'DISCONNECTED' ? 'replay' : 'live'
    this.manual = this.connection === 'live' && initial.state?.mode === 'MANUAL'
    if (!this.manual) this.tookControl = false
    this.modeError = ''
    const buffer = this.terminal.buffer.active
    const scrollLine = buffer.viewportY < buffer.baseY ? buffer.viewportY : null
    this.terminal.reset()
    if (generation === 1) this.syncSize(currentTerminalSize())
    else this.syncSize({ cols: this.terminal.cols, rows: this.terminal.rows })
    if (initial.replay) this.terminal.write(initial.replay, () => {
      if (generation !== this.generation || this.disposed) return
      if (scrollLine !== null) this.terminal.scrollToLine(scrollLine)
      this.rerender()
    })
    initialized = true
    for (const event of pending) this.onEvent(event)
    this.rerender()
  }

  async close(): Promise<void> {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    await this.modeChange
    if (this.tookControl && this.connection === 'live') await this.client.request('sessions.mode', { id: this.sessionId, mode: 'AUTO' }).catch(() => {})
    await this.subscription?.unsubscribe().catch(() => {}); this.terminal.dispose()
  }

  offline(): void {
    this.connection = 'offline'
    this.manual = false
    this.generation++
    this.rerender()
  }

  async reconnect(): Promise<void> {
    if (this.disposed) return
    this.subscription?.detach()
    this.subscription = null
    this.remoteCols = 0
    this.remoteRows = 0
    await this.start()
  }

  render(width: number): string[] {
    const modeLabel = this.connection !== 'live' ? t(this.locale, this.connection)
      : this.modeChange ? t(this.locale, 'switchingMode')
      : t(this.locale, this.manual ? 'manual' : 'readOnly')
    const header = [
      borderTop(width, t(this.locale, 'session', { id: this.sessionId }), modeLabel),
      borderRow(width, this.manual ? selected(` ${modeLabel} `) : dim(` ${modeLabel} `)),
      borderBottom(width),
    ]

    const controls = this.connection !== 'live' || this.modeChange
      ? t(this.locale, 'terminalReplayControls')
      : t(this.locale, this.manual ? 'terminalControlsManual' : 'terminalControlsReadOnly')
    const short = this.connection !== 'live' || this.modeChange
      ? t(this.locale, 'compactReplay')
      : t(this.locale, this.manual ? 'compactManual' : 'compactReadOnly')
    const footer = borderedPanel(width, [dim(visibleWidth(controls) <= width - 4 ? controls : short), ...(this.modeError ? [this.modeError] : [])])

    const chromeRows = header.length + footer.length
    const bodyRows = Math.max(1, terminalDimensions().rows - chromeRows)
    this.syncSize({ cols: Math.max(20, Math.min(500, width)), rows: bodyRows })

    const buffer = this.terminal.buffer.active
    const start = Math.max(0, buffer.viewportY)
    const body: string[] = []
    for (let row = 0; row < bodyRows; row++) {
      const absoluteRow = start + row
      const cursor = absoluteRow === buffer.baseY + buffer.cursorY
      const line = renderTerminalLine(this.terminal, absoluteRow, width, cursor)
      body.push(truncateToWidth(line, width))
    }

    return [...header, ...body, ...footer]
  }

  handleInput(data: string): void {
    // Kitty reports press+release; never forward releases into the remote PTY.
    if (isKeyRelease(data)) return
    // Use matchesKey so kitty CSI-u / xterm modifyOtherKeys encodings of Ctrl+]
    // and Ctrl+\ are recognized; raw `\x1d`/`\x1c` alone misses `\x1b[93;5u` etc.
    // and those sequences get forwarded into the PTY as literal `3;5u`.
    if (matchesKey(data, 'ctrl+]')) { this.onExit?.(); return }
    if (!this.manual) {
      if (matchesKey(data, 'pageUp')) { this.terminal.scrollPages(-1); this.rerender(); return }
      if (matchesKey(data, 'pageDown')) { this.terminal.scrollPages(1); this.rerender(); return }
      if (matchesKey(data, 'home')) { this.terminal.scrollToTop(); this.rerender(); return }
      if (matchesKey(data, 'end')) { this.terminal.scrollToBottom(); this.rerender(); return }
    }
    if (this.connection !== 'live' || this.disposed || this.modeChange) return
    if ((!this.manual && matchesKey(data, 'm')) || (this.manual && matchesKey(data, 'ctrl+\\'))) {
      this.modeChange = this.changeMode(!this.manual).finally(() => {
        this.modeChange = null
        if (!this.disposed) this.rerender()
      })
      this.rerender()
      return
    }
    // Drop xterm automatic OSC/DCS replies (color/title queries); they must not reach the PTY.
    if (
      data.startsWith('\x1b]') ||
      data.startsWith('\x1bP') ||
      data.startsWith('\x1b_') ||
      data.startsWith('\x1b^') ||
      data.startsWith('\x1bX')
    ) {
      return
    }
    if (this.manual) {
      // Decode kitty CSI-u printables (`\x1b[97u` → `a`) before forwarding; leave
      // traditional CSI arrows / enter / etc. unchanged for the remote shell.
      const text = printableInput(data) || data
      void this.client.request('sessions.input', { id: this.sessionId, text, appendNewline: false, manual: true }).catch(() => {})
    }
  }

  private async changeMode(take: boolean): Promise<void> {
    const generation = this.generation
    this.modeError = ''
    try {
      await this.client.request('sessions.mode', { id: this.sessionId, mode: take ? 'MANUAL' : 'AUTO' })
      if (this.connection !== 'live' || (!this.disposed && generation !== this.generation)) return
      this.manual = take
      this.tookControl = take
      if (take && !this.disposed) this.syncSize({ cols: this.terminal.cols, rows: this.terminal.rows })
    } catch (error) {
      if (this.connection !== 'live' || this.disposed) return
      if ((error as { status?: number })?.status === 404) this.showReplay()
      else this.modeError = t(this.locale, 'error', { message: error instanceof Error ? error.message : String(error) })
    }
  }

  private showReplay(): void {
    this.connection = 'replay'
    this.manual = false
    this.tookControl = false
    this.modeError = ''
    this.rerender()
  }

  private onEvent(event: RpcEvent): void {
    const data = event.data as Record<string, any>
    if (event.event === 'session.data' && typeof data.raw === 'string') this.terminal.write(data.raw, () => this.rerender())
    if (event.event === 'session.mode' && this.connection === 'live') {
      this.manual = data.mode === 'MANUAL'
      if (!this.manual) {
        this.tookControl = false
        this.remoteCols = this.remoteRows = 0
      }
      this.rerender()
    }
    if (event.event === 'session.closed' || (event.event === 'session.state' && data.state === 'DISCONNECTED')) this.showReplay()
  }

  private syncSize(size: { cols: number; rows: number }): void {
    if (this.terminal.cols !== size.cols || this.terminal.rows !== size.rows) {
      this.terminal.resize(size.cols, size.rows)
    }
    if (this.connection !== 'live' || this.disposed || !this.tookControl || !this.manual) {
      this.remoteCols = this.remoteRows = 0
      return
    }
    if (this.remoteCols === size.cols && this.remoteRows === size.rows) return
    this.remoteCols = size.cols
    this.remoteRows = size.rows
    void this.client.request('sessions.resize', { id: this.sessionId, ...size }).catch(() => {
      if (this.remoteCols === size.cols && this.remoteRows === size.rows) {
        this.remoteCols = 0
        this.remoteRows = 0
      }
    })
  }
}

export async function runTui(client: SocketClient, locale = resolveCliLocale()): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error(t(locale, 'interactiveRequired'))
  const tui = new TUI(new ShellinkProcessTerminal())
  let screen: Component
  let reconnecting = false
  let stopped = false
  let finish!: () => void
  const done = new Promise<void>((resolve) => { finish = resolve })
  const dashboard = new Dashboard(client, () => tui.requestRender(), locale, tui)
  screen = dashboard; tui.addChild(screen); tui.setFocus(screen)
  const reconnect = async (): Promise<void> => {
    if (reconnecting || stopped) return
    reconnecting = true
    while (!stopped) {
      try {
        await client.connect()
        if (screen === dashboard) await dashboard.reconnect()
        else if (screen instanceof TerminalScreen) await screen.reconnect()
        reconnecting = false
        tui.requestRender()
        return
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
    }
    reconnecting = false
  }
  const onDisconnected = () => {
    if (screen instanceof TerminalScreen) screen.offline()
    void reconnect()
  }
  client.on('disconnected', onDisconnected)
  dashboard.onQuit = () => { tui.stop(); finish() }
  const openSession = (id: string) => {
    const terminal = new TerminalScreen(client, id, () => tui.requestRender(), locale, tui)
    tui.removeChild(screen); screen = terminal; tui.addChild(screen); tui.setFocus(screen)
    terminal.onExit = () => void terminal.close().finally(() => {
      tui.removeChild(screen); screen = dashboard; tui.addChild(screen); tui.setFocus(screen); void dashboard.refresh()
    })
    void terminal.start().catch(() => terminal.onExit?.())
  }
  dashboard.onOpenSession = openSession
  dashboard.onOpenProfile = async profileId => {
    const session = await client.request<{ id: string }>('sessions.create', { profileId, ...currentTerminalSize() })
    return session.id
  }
  await dashboard.refresh(); tui.start(); await done
  stopped = true
  client.off('disconnected', onDisconnected)
}

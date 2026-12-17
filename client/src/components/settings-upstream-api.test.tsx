// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { I18nProvider } from '@/i18n'
import { ThemeContext } from '@/theme-context'
import { SettingsDialog } from './settings-dialog'

let root: Root
let container: HTMLDivElement
let upstreamPuts: unknown[] = []
let upstreamResponse: Record<string, unknown>
let keysResponse: unknown[]

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}
async function flush() {
  for (let i = 0; i < 10; i++) await act(async () => { await new Promise(r => setTimeout(r, 0)) })
}

beforeAll(() => { (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true })

beforeEach(() => {
  upstreamPuts = []
  upstreamResponse = { agentrouter: 'responses', platforms: ['agentrouter'] }
  keysResponse = []
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/api/settings/upstream-api')) {
      if (init?.method === 'PUT') {
        upstreamPuts.push(JSON.parse(String(init.body)))
        const patch = JSON.parse(String(init.body))
        upstreamResponse = { ...upstreamResponse, ...patch, platforms: (upstreamResponse as any)?.platforms ?? ['agentrouter'] }
      }
      return json(upstreamResponse)
    }
    if (url.endsWith('/api/keys')) return json(keysResponse)
    if (url.endsWith('/api/settings/update-check')) return json({ enabled: false })
    if (url.endsWith('/api/settings/compression')) return json({})
    if (url.endsWith('/api/settings/version')) return json({ version: null })
    if (url.endsWith('/api/update/status')) return json({ status: 'disabled', version: null, baseBranch: 'main' })
    return json({}, 200)
  }))
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  vi.unstubAllGlobals()
})

async function mountDialog() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  act(() => {
    root.render(
      <QueryClientProvider client={client}>
        <I18nProvider initialLocale="en">
          <ThemeContext.Provider value={{ theme: 'light', setTheme: () => {}, resolvedDark: false }}>
            <SettingsDialog open onOpenChange={() => {}} />
          </ThemeContext.Provider>
        </I18nProvider>
      </QueryClientProvider>,
    )
  })
  await flush()
}

describe('UpstreamApiRows', () => {
  it('hides the block when no configured key is a multi-protocol provider', async () => {
    keysResponse = [
      { id: 1, platform: 'groq', label: 'x', maskedKey: 'k', baseUrl: null, status: 'active', enabled: true, keyless: false, exportable: false, createdAt: '', lastCheckedAt: null, lastHealthError: null },
      { id: 2, platform: 'custom', label: 'y', maskedKey: 'k', baseUrl: 'http://x', status: 'active', enabled: true, keyless: false, exportable: false, createdAt: '', lastCheckedAt: null, lastHealthError: null },
    ]
    await mountDialog()
    expect(document.body.textContent).not.toContain('Upstream endpoint (platform default)')
    expect(document.body.textContent).not.toContain('AgentRouter')
  })

  it('renders the row when an agentrouter key is configured and PUTs on switch', async () => {
    keysResponse = [
      { id: 3, platform: 'agentrouter', label: 'ar', maskedKey: 'k', baseUrl: null, status: 'active', enabled: true, keyless: false, exportable: false, createdAt: '', lastCheckedAt: null, lastHealthError: null },
    ]
    upstreamResponse = { agentrouter: 'responses', platforms: ['agentrouter'] }
    await mountDialog()
    expect(document.body.textContent).toContain('Upstream endpoint (platform default)')
    expect(document.body.textContent).toContain('AgentRouter')

    const responses = [...document.querySelectorAll('[role="radio"]')]
    const chatRadio = responses.find(el => el.textContent?.includes('/v1/chat/completions'))
    expect(chatRadio).toBeTruthy()
    await act(async () => { (chatRadio as HTMLElement).click() })
    await flush()
    expect(upstreamPuts).toContainEqual({ agentrouter: 'chat' })
  })

  it('falls back safely on an old response without the platforms field', async () => {
    keysResponse = [
      { id: 3, platform: 'agentrouter', label: 'ar', maskedKey: 'k', baseUrl: null, status: 'active', enabled: true, keyless: false, exportable: false, createdAt: '', lastCheckedAt: null, lastHealthError: null },
    ]
    upstreamResponse = { agentrouter: 'responses' }
    await mountDialog()
    expect(document.body.textContent).toContain('Upstream endpoint (platform default)')
    expect(document.body.textContent).toContain('AgentRouter')
  })
})

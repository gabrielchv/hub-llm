'use client'

import { useCallback, useEffect, useRef, useState } from 'react'

/**
 * The hybrid interface: structured results on the left, agent chat on the right.
 *
 * Results stream in per store over SSE, so a slow store never blocks a fast one, and the
 * health strip shows exactly which marketplaces answered. A red store is visible and
 * explained rather than silently absent — that is the whole point.
 */

type Verdict = 'ok' | 'degraded' | 'broken' | 'unknown'

interface StoreHealth {
  id: string
  label: string
  /** 'never' means this store is deliberately scraped logged out. */
  session: string
  verdict: Verdict
  reason: string | null
  detail: string | null
  action: string | null
  resultCount: number
  heat: string
  latencyMs: number | null
  transport: string
}

interface Offer {
  storeId: string
  title: string
  priceBrl: number
  originalPriceBrl: number | null
  shippingBrl: number | null
  freeShipping: boolean | null
  totalBrl: number | null
  url: string
  image: string | null
  seller: string | null
  rating: number | null
  reviewsCount: number | null
  condition: string
  capturedAt: string
}

interface Group {
  key: string
  basis: string
  bestTotalBrl: number | null
  shippingUnknown: boolean
  offers: Offer[]
}

interface InteractiveSession {
  id: number
  storeId: string
  mode: 'login' | 'unblock'
  status: string
  message: string | null
  outcome: string | null
}

interface AgentInfo {
  id: string
  label: string
  description: string
}

interface ChatEntry {
  role: 'user' | 'assistant'
  content: string
  activity?: string[]
}

const storeLabel = (stores: StoreHealth[], id: string): string =>
  stores.find((s) => s.id === id)?.label ?? id

const brl = (value: number | null | undefined): string =>
  value === null || value === undefined
    ? '—'
    : value.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })

export default function Page() {
  const [query, setQuery] = useState('')
  const [searching, setSearching] = useState(false)
  const [health, setHealth] = useState<StoreHealth[]>([])
  const [groups, setGroups] = useState<Group[]>([])
  const [progress, setProgress] = useState<{ settled: number; total: number } | null>(null)
  const [storeEvents, setStoreEvents] = useState<Record<string, { verdict: string; reason: string | null; n: number }>>({})
  const [unreadAlerts, setUnreadAlerts] = useState(0)
  const [error, setError] = useState<string | null>(null)
  const [sessions, setSessions] = useState<InteractiveSession[]>([])
  const [sessionBusy, setSessionBusy] = useState<string | null>(null)
  const [hidden, setHidden] = useState(0)

  const [agents, setAgents] = useState<AgentInfo[]>([])
  const [agentId, setAgentId] = useState('search-strategist')
  const [chat, setChat] = useState<ChatEntry[]>([])
  const [draft, setDraft] = useState('')
  const [thinking, setThinking] = useState(false)
  const logRef = useRef<HTMLDivElement>(null)

  const loadHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' })
      const body = (await res.json()) as { stores: StoreHealth[] }
      setHealth(body.stores)
    } catch {
      /* the strip simply stays as it was */
    }
  }, [])

  const loadAlerts = useCallback(async () => {
    try {
      const res = await fetch('/api/alerts', { cache: 'no-store' })
      const body = (await res.json()) as { unread: number }
      setUnreadAlerts(body.unread)
    } catch {
      /* non-fatal */
    }
  }, [])

  const loadSessions = useCallback(async () => {
    try {
      const res = await fetch('/api/session', { cache: 'no-store' })
      const body = (await res.json()) as { open: InteractiveSession[] }
      setSessions(body.open)
    } catch {
      /* non-fatal */
    }
  }, [])

  /** Ask the worker to open a browser window on the machine's screen. */
  const openWindow = useCallback(
    async (storeId: string, mode: 'login' | 'unblock') => {
      setSessionBusy(storeId)
      try {
        const res = await fetch('/api/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ storeId, mode }),
        })
        const body = (await res.json()) as { error?: string }
        if (body.error !== undefined) setError(body.error)
        await loadSessions()
      } finally {
        setSessionBusy(null)
      }
    },
    [loadSessions],
  )

  const answerWindow = useCallback(
    async (id: number, action: 'finish' | 'cancel') => {
      await fetch('/api/session', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, action }),
      })
      await loadSessions()
      // The verification takes a moment; refresh the strip once it lands.
      setTimeout(() => {
        void loadSessions()
        void loadHealth()
      }, 4000)
    },
    [loadSessions, loadHealth],
  )

  useEffect(() => {
    void loadHealth()
    void loadAlerts()
    void loadSessions()
    void fetch('/api/chat')
      .then((r) => r.json())
      .then((b: { agents: AgentInfo[] }) => setAgents(b.agents))
      .catch(() => undefined)
    const slow = setInterval(() => {
      void loadHealth()
      void loadAlerts()
    }, 30_000)
    // A window the user is standing in front of needs a much tighter poll than the strip.
    const fast = setInterval(() => void loadSessions(), 2_000)
    return () => {
      clearInterval(slow)
      clearInterval(fast)
    }
  }, [loadHealth, loadAlerts, loadSessions])

  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight, behavior: 'smooth' })
  }, [chat, thinking])

  const runSearch = useCallback(
    async (text: string) => {
      const term = text.trim()
      if (term === '' || searching) return

      setSearching(true)
      setError(null)
      setGroups([])
      setStoreEvents({})
      setProgress(null)
      setHidden(0)

      try {
        const res = await fetch('/api/search', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ query: term, pages: 1 }),
        })
        if (!res.ok) {
          const body = (await res.json()) as { error?: string }
          throw new Error(body.error ?? `search failed (${res.status})`)
        }
        const { searchId } = (await res.json()) as { searchId: number }

        // Per-store events arrive as each job settles; results at the end.
        const stream = new EventSource(`/api/search/${searchId}/stream`)

        stream.addEventListener('store', (event) => {
          const data = JSON.parse((event as MessageEvent<string>).data) as {
            storeId: string
            verdict: string
            reason: string | null
            resultCount: number
          }
          setStoreEvents((prev) => ({
            ...prev,
            [data.storeId]: { verdict: data.verdict, reason: data.reason, n: data.resultCount },
          }))
        })

        stream.addEventListener('progress', (event) => {
          const data = JSON.parse((event as MessageEvent<string>).data) as {
            settled: number
            total: number
          }
          setProgress(data)
        })

        stream.addEventListener('results', (event) => {
          const data = JSON.parse((event as MessageEvent<string>).data) as {
            groups: Group[]
            hiddenIrrelevant?: number
          }
          setGroups(data.groups)
          setHidden(data.hiddenIrrelevant ?? 0)
        })

        stream.addEventListener('end', () => {
          stream.close()
          setSearching(false)
          void loadHealth()
          void loadAlerts()
        })

        stream.onerror = () => {
          stream.close()
          setSearching(false)
          setError('lost the connection to the search stream')
        }
      } catch (err) {
        setSearching(false)
        setError(err instanceof Error ? err.message : String(err))
      }
    },
    [searching, loadHealth, loadAlerts],
  )

  const send = useCallback(async () => {
    const text = draft.trim()
    if (text === '' || thinking) return
    const next: ChatEntry[] = [...chat, { role: 'user', content: text }]
    setChat(next)
    setDraft('')
    setThinking(true)

    try {
      const res = await fetch('/api/chat', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          agentId,
          messages: next.map((m) => ({ role: m.role, content: m.content })),
        }),
      })
      const body = (await res.json()) as {
        text?: string
        activity?: string[]
        error?: string
        detail?: string
      }
      setChat([
        ...next,
        {
          role: 'assistant',
          content: body.text ?? body.error ?? 'no reply',
          activity: body.activity ?? (body.detail ? [body.detail] : []),
        },
      ])
    } catch (err) {
      setChat([
        ...next,
        { role: 'assistant', content: err instanceof Error ? err.message : String(err) },
      ])
    } finally {
      setThinking(false)
    }
  }, [agentId, chat, draft, thinking])

  const liveHealth = health.map((store) => {
    const live = storeEvents[store.id]
    return live === undefined
      ? store
      : { ...store, verdict: live.verdict as Verdict, reason: live.reason, resultCount: live.n }
  })

  const redStores = liveHealth.filter((s) => s.verdict === 'broken')

  return (
    <main className="shell">
      <section>
        <div className="panel">
          <form
            className="searchbar"
            onSubmit={(event) => {
              event.preventDefault()
              void runSearch(query)
            }}
          >
            <input
              type="search"
              value={query}
              placeholder="o que você procura? ex: tênis vans half cab 40"
              onChange={(event) => setQuery(event.target.value)}
              aria-label="termo de busca"
            />
            <button className="btn" type="submit" disabled={searching}>
              {searching ? 'buscando…' : 'buscar'}
            </button>
            {unreadAlerts > 0 && (
              <button
                type="button"
                className="btn btn-quiet"
                onClick={() => {
                  void fetch('/api/alerts', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ all: true }),
                  }).then(() => loadAlerts())
                }}
              >
                {unreadAlerts} aviso{unreadAlerts === 1 ? '' : 's'}
              </button>
            )}
          </form>

          <div className="health" role="list" aria-label="estado das lojas">
            {liveHealth.map((store) => {
              const needsHelp =
                store.reason === 'challenge' ||
                store.reason === 'blocked' ||
                store.reason === 'session_expired' ||
                store.reason === 'no_session'
              const canLogIn = store.session !== 'never' && store.reason !== 'not_implemented'
              return (
              <button
                key={store.id}
                className="chip"
                type="button"
                role="listitem"
                disabled={sessionBusy === store.id || !canLogIn}
                onClick={() => {
                  if (!canLogIn) return
                  void openWindow(store.id, needsHelp && store.reason !== 'no_session' ? 'unblock' : 'login')
                }}
                title={
                  store.verdict === 'ok'
                    ? `${store.label}: ${store.resultCount} resultados${
                        store.latencyMs ? `, ${store.latencyMs} ms` : ''
                      }`
                    : `${store.label}: ${store.reason ?? store.verdict}${
                        store.detail ? ` — ${store.detail}` : ''
                      }${store.action ? `\nação: ${store.action}` : ''}${
                        canLogIn ? '\n\nclique para abrir o navegador' : ''
                      }`
                }
              >
                <i className={`dot ${store.verdict}`} aria-hidden="true" />
                {store.label}
                {store.verdict === 'ok' && store.resultCount > 0 && (
                  <span className="n">{store.resultCount}</span>
                )}
                {needsHelp && canLogIn && <span className="fix">resolver</span>}
              </button>
              )
            })}
          </div>

          {sessions.length > 0 && (
            <div className="sessions" role="status">
              {sessions.map((session) => (
                <div className="session" key={session.id}>
                  <div>
                    <strong>{storeLabel(liveHealth, session.storeId)}</strong>{' '}
                    <span className="muted">
                      {session.mode === 'login' ? 'login' : 'desbloqueio'}
                    </span>
                    <div className="muted">{session.message ?? session.status}</div>
                  </div>
                  <div className="session-actions">
                    <button
                      className="btn"
                      type="button"
                      disabled={session.status !== 'waiting'}
                      onClick={() => void answerWindow(session.id, 'finish')}
                    >
                      terminei
                    </button>
                    <button
                      className="btn btn-quiet"
                      type="button"
                      onClick={() => void answerWindow(session.id, 'cancel')}
                    >
                      cancelar
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          {progress !== null && progress.total > 0 && (
            <div className="progress">
              {progress.settled} de {progress.total} lojas
              <div className="bar">
                <i style={{ width: `${Math.round((progress.settled / progress.total) * 100)}%` }} />
              </div>
            </div>
          )}

          {error !== null && (
            <div className="alerts" role="alert">
              {error}
            </div>
          )}

          {redStores.length > 0 && !searching && (
            <div className="alerts">
              {redStores.map((store) => (
                <div key={store.id}>
                  <strong>{store.label}</strong> <span className="muted">{store.reason}</span>
                  {store.action !== null && <> — {store.action}</>}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="results">
          {hidden > 0 && (
            <p className="muted" style={{ margin: '0 4px' }}>
              {hidden} resultado{hidden === 1 ? '' : 's'} sem relação com a busca{' '}
              {hidden === 1 ? 'foi ocultado' : 'foram ocultados'}
            </p>
          )}
          {groups.length === 0 && !searching && (
            <div className="panel empty">
              nenhum resultado ainda. faça uma busca — as lojas aparecem uma a uma.
            </div>
          )}

          {groups.map((group) => {
            const best = group.offers[0]
            if (best === undefined) return null
            return (
              <article className="panel group" key={group.key}>
                <header>
                  {/* Plain <img>: the thumbnails are remote store CDNs, and next/image
                      would need every one of them allow-listed to render at all. */}
                  {best.image !== null && best.image !== undefined ? (
                    <img className="thumb" src={best.image} alt="" loading="lazy" decoding="async" />
                  ) : (
                    <div className="thumb thumb-empty" aria-hidden="true" />
                  )}
                  <div className="headline">
                    <h2>{best.title}</h2>
                    <div className="offer-count muted">
                      {group.offers.length === 1
                        ? '1 oferta'
                        : `${group.offers.length} ofertas · ${new Set(group.offers.map((o) => o.storeId)).size} lojas`}
                    </div>
                  </div>
                  <span className="total">
                    {group.bestTotalBrl !== null ? brl(group.bestTotalBrl) : brl(best.priceBrl)}
                    {group.shippingUnknown && (
                      <span className="badge unknown">frete a confirmar</span>
                    )}
                  </span>
                </header>

                <div className="offers">
                  {group.offers.map((offer) => (
                    <a
                      className="offer"
                      key={`${offer.storeId}-${offer.url}`}
                      href={offer.url}
                      target="_blank"
                      rel="noreferrer noopener"
                    >
                      <span className="store">{offer.storeId}</span>
                      <span className="meta">
                        {offer.seller !== null && <>{offer.seller} · </>}
                        {offer.freeShipping === true
                          ? 'frete grátis'
                          : offer.shippingBrl !== null
                            ? `frete ${brl(offer.shippingBrl)}`
                            : 'frete a confirmar'}
                        {offer.condition === 'used' && (
                          <>
                            {' '}
                            <span className="badge used">usado</span>
                          </>
                        )}
                        {offer.rating !== null && <> · {offer.rating.toFixed(1)}★</>}
                      </span>
                      <span className="price">
                        {offer.originalPriceBrl !== null &&
                          offer.originalPriceBrl > offer.priceBrl && (
                            <s>{brl(offer.originalPriceBrl)}</s>
                          )}
                        <strong>{brl(offer.priceBrl)}</strong>
                      </span>
                    </a>
                  ))}
                </div>
              </article>
            )
          })}
        </div>
      </section>

      <aside className="panel chat">
        <header>
          <select
            value={agentId}
            onChange={(event) => setAgentId(event.target.value)}
            aria-label="agente"
            title={agents.find((a) => a.id === agentId)?.description ?? ''}
          >
            {agents.map((agent) => (
              <option key={agent.id} value={agent.id}>
                {agent.label}
              </option>
            ))}
          </select>
        </header>

        <div className="log" ref={logRef}>
          {chat.length === 0 && (
            <p className="muted">
              pergunte algo. o agente lê os resultados já buscados e diz qual vale a pena.
            </p>
          )}
          {chat.map((entry, index) => (
            <div key={index}>
              {(entry.activity ?? []).map((line, i) => (
                <div className="activity" key={i}>
                  {line}
                </div>
              ))}
              <div className={`msg ${entry.role}`}>{entry.content}</div>
            </div>
          ))}
          {thinking && <div className="activity">pensando…</div>}
        </div>

        <form
          className="composer"
          onSubmit={(event) => {
            event.preventDefault()
            void send()
          }}
        >
          <textarea
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey) {
                event.preventDefault()
                void send()
              }
            }}
            placeholder="ex: qual o mais barato somando frete?"
            aria-label="mensagem"
          />
          <button className="btn" type="submit" disabled={thinking}>
            enviar
          </button>
        </form>
      </aside>
    </main>
  )
}

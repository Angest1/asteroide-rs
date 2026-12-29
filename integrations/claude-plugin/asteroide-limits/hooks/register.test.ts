import { expect, test } from 'claude-code/testing'

const MEASURED = {
  context: { window: 200000 },
  rateLimits: [
    { kind: 'five_hour', percentUsed: 41.5, resetsAt: '2026-12-28T20:00:00Z' },
    { kind: 'spend_limit', percentUsed: 9 },
  ],
  changed: ['rateLimits'],
} as const

test('sends only the plan windows, and only to this computer', async ($, on) => {
  const sent: { url: string; body: unknown }[] = []
  on('http.fetch', (_, e) => {
    sent.push({ url: e.url, body: JSON.parse(String(e.init?.body)) })
    return { value: { status: 200, ok: true, headers: {}, text: '' } }
  })
  on('session.measure', (_, e) => ({ changed: e.changed }))

  await $.session.measure(MEASURED as never)

  expect(sent).toEqual([
    {
      url: 'http://127.0.0.1:4318/limits/claude',
      body: {
        version: 1,
        windows: [{ kind: 'five_hour', percentUsed: 41.5, resetsAt: '2026-12-28T20:00:00Z' }],
      },
    },
  ])
})

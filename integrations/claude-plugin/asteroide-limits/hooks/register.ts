import type { Register } from 'claude-code'
import { PORTS } from './ports'

const KINDS = ['five_hour', 'seven_day']

// Only the percentage and the reset time of each window leave the session, and only to this
// computer. No prompt, path, session id or credential is read. It never starts a model request.
export const register: Register = on => {
  on('session.measure', async ($, e, next) => {
    const measured = await next(e)
    const windows = e.rateLimits
      .filter(limit => KINDS.includes(limit.kind))
      .map(({ kind, percentUsed, resetsAt }) => ({ kind, percentUsed, resetsAt }))
    if (windows.length === 0) return measured

    const body = JSON.stringify({ version: 1, windows })
    for (const port of PORTS) {
      try {
        const { ok } = await $.http.fetch(`http://127.0.0.1:${port}/limits/claude`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
          timeoutMs: 1500,
          redirect: 'manual',
        })
        if (ok) break
      } catch {
        // AsteroIDE is closed: the session goes on as if nothing happened.
      }
    }
    return measured
  })
}

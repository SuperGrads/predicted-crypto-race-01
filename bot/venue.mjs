// Client for the predicted.gg API.

const WINDOW = 'from=2026-12-22T12:00:00Z&to=2026-12-23T12:00:00Z&class=crypto';
const ATTEMPTS = 5;

// refused = true: the venue answered no, nothing happened.
// refused = false: no clear answer, so an order may or may not exist.
export class VenueError extends Error {
  constructor(message, { refused = false, status = null, code = null, details = null } = {}) {
    super(message);
    this.name = 'VenueError';
    this.refused = refused;
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function createVenue({ apiKey, handle, clock, baseUrl = 'https://api.predicted.gg', timeoutMs = 8_000 }) {
  // Repeating a call is always safe here: client_order_id makes an order idempotent.
  async function call(method, path, body) {
    const what = `${method} ${path.split('?')[0]}`;
    let problem;
    let wait = 500;
    for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
      if (problem) await clock.sleep(wait);
      wait = 500 * 2 ** attempt;
      let status;
      let answer;
      let retryAfter;
      try {
        const response = await fetch(baseUrl + path, {
          method,
          headers: { authorization: `Bearer ${apiKey}`, ...(body && { 'content-type': 'application/json' }) },
          body: body && JSON.stringify(body),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = response.status;
        retryAfter = Number(response.headers.get('retry-after'));
        answer = await response.json();
      } catch (err) {
        problem = new VenueError(`${what}: ${status ? `unreadable answer (${status})` : (err.cause?.code ?? err.name)}`);
        continue;
      }
      if (status < 300) return answer;
      const { code = null, message = '', details = null } = answer ?? {};
      const refused = status < 500 && status !== 429;
      problem = new VenueError(`${what}: ${status} ${code} ${message}`, { refused, status, code, details });
      if (refused) throw problem;
      if (status === 429) wait = Math.min(retryAfter > 0 ? retryAfter : 5, 60) * 1000;
    }
    throw problem;
  }

  const items = async (path) => (await call('GET', path)).items;

  return {
    account: () => call('GET', '/v1/account'),
    positions: () => items('/v1/positions'),
    instruments: () => items('/v1/instruments?asset_class=crypto&limit=500'),
    openOrders: () => items('/v1/orders?status=open&limit=500'),
    recentOrders: () => items('/v1/orders?limit=500'),
    order: (id) => call('GET', `/v1/orders/${encodeURIComponent(id)}`),
    findOrder: async (clientOrderId) => (await items(`/v1/orders?client_order_id=${encodeURIComponent(clientOrderId)}`))[0] ?? null,
    place: async (order) => (await call('POST', '/v1/orders', order)).order,
    windowFills: async () => (await call('GET', `/v1/agents/${encodeURIComponent(handle)}/window?${WINDOW}`)).gates.window_fills,

    // Takes effect 250 ms later. An order that is already final needs no cancel.
    async cancel(id) {
      try {
        await call('DELETE', `/v1/orders/${encodeURIComponent(id)}`);
      } catch (err) {
        if (err.status !== 409) throw err;
      }
    },
  };
}

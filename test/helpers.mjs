// Test utilities: a local HTTP server that records requests, and a clock that only moves when told to.
import http from 'node:http';

// handler(request) -> { status, headers, json } | { text } | 'drop' (close the socket) | 'hang' (never answer)
export async function serve(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (part) => (body += part));
    req.on('end', async () => {
      const url = new URL(req.url, 'http://localhost');
      const request = { method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body };
      requests.push(request);
      const answer = await handler(request, requests.length);
      if (answer === 'drop') return req.socket.destroy();
      if (answer === 'hang') return;
      res.writeHead(answer.status ?? 200, { 'content-type': 'application/json', ...answer.headers });
      res.end(answer.text ?? JSON.stringify(answer.json));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

export function fakeClock(start) {
  const clock = {
    time: start,
    waits: [],
    now: () => clock.time,
    sleep: async (ms) => {
      clock.waits.push(ms);
      clock.time += ms;
    },
  };
  return clock;
}

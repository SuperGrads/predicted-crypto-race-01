// Only one copy of the bot may run. It holds a port on this machine for as long as it lives, so
// nothing is left behind after a crash. Resolves to a function that lets go again.
import net from 'node:net';

export function onlyCopy(port) {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once('error', (err) => {
      reject(err.code === 'EADDRINUSE' ? new Error(`a copy of the bot is already running (port ${port} is taken)`) : err);
    });
    server.listen({ port, host: '127.0.0.1', exclusive: true }, () => {
      server.unref();
      resolve(() => new Promise((done) => server.close(done)));
    });
  });
}

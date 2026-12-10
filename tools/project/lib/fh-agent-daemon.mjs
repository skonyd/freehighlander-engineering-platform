// Detached key holder started by `fh approver unlock`. argv: <socket path> <ttl ms>; key (base64 DER) on stdin.
import { chmod, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';

const [socket, ttl] = process.argv.slice(2);
let key = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) key += chunk;

const cleanup = async () => {
  key = '';
  await rm(socket, { force: true });
  await rm(`${socket}.pid`, { force: true });
  process.exit(0);
};
const server = net.createServer((connection) => {
  connection.on('error', () => undefined);
  connection.end(key);
});
server.listen(socket, async () => {
  await chmod(socket, 0o600);
  await writeFile(`${socket}.pid`, `${process.pid}\n`, { mode: 0o600 });
  process.stdout.write('ready\n');
  setTimeout(cleanup, Number(ttl));
});
process.on('SIGTERM', cleanup);
process.on('SIGINT', cleanup);

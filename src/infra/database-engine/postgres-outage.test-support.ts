import { once } from "node:events";
import { Worker } from "node:worker_threads";

// PostgreSQL clients block their thread while they wait, so the proxy needs a thread of its own.
const PROXY = `
const net = require("node:net");
const { parentPort, workerData } = require("node:worker_threads");
const sockets = new Set();
let down = false;
const server = net.createServer((client) => {
  if (down) {
    client.destroy();
    return;
  }
  const upstream = net.createConnection(workerData);
  for (const [socket, peer] of [[client, upstream], [upstream, client]]) {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => {
      sockets.delete(socket);
      peer.destroy();
    });
    socket.pipe(peer);
  }
});
parentPort.on("message", (next) => {
  down = next;
  if (down) {
    for (const socket of sockets) {
      socket.destroy();
    }
  }
  parentPort.postMessage("done");
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
`;

/** A PostgreSQL address that can stop answering: live connections drop and new ones are refused. */
export async function startPostgresOutageProxy(connection: string) {
  const url = new URL(connection);
  const worker = new Worker(PROXY, {
    eval: true,
    workerData: { host: url.hostname, port: Number(url.port || 5432) },
  });
  const [port] = await once(worker, "message");
  url.hostname = "127.0.0.1";
  url.port = String(port);
  const setDown = async (down: boolean) => {
    const applied = once(worker, "message");
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- A Node worker has no target origin.
    worker.postMessage(down);
    await applied;
  };
  return {
    connection: url.toString(),
    cut: () => setDown(true),
    restore: () => setDown(false),
    stop: () => worker.terminate(),
  };
}

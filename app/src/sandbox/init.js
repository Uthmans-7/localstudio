// Runs INSIDE the bubblewrap sandbox (as Node, via ELECTRON_RUN_AS_NODE).
//
// The sandbox has its own network namespace containing nothing but a private
// loopback interface, so the office engine cannot reach the internet or the
// host's network. Two byte-level relays connect it to the app through Unix
// sockets that live in the one writable directory shared with the host:
//
//   host -> engine : <run>/cool.sock  ->  127.0.0.1:COOL_PORT  (editor UI + websocket)
//   engine -> host : 127.0.0.1:WOPI_PORT  ->  <run>/wopi.sock  (file access, WOPI)
//
// This script starts the relays, then starts coolwsd and mirrors its fate.
"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const net = require("node:net");

const [runDir, coolPort, wopiPort, ...engineCommand] = process.argv.slice(2);

function pipePair(a, b) {
  a.pipe(b);
  b.pipe(a);
  const close = () => {
    a.destroy();
    b.destroy();
  };
  a.on("error", close);
  b.on("error", close);
  a.on("close", close);
  b.on("close", close);
}

function relay(listenOn, connectTo) {
  const server = net.createServer((client) => {
    const upstream = net.connect(connectTo);
    pipePair(client, upstream);
  });
  server.on("error", (err) => {
    console.error(`[sandbox] relay error: ${err.message}`);
    process.exit(70);
  });
  server.listen(listenOn);
  return server;
}

const coolSock = `${runDir}/cool.sock`;
fs.rmSync(coolSock, { force: true });
relay({ path: coolSock }, { host: "127.0.0.1", port: Number(coolPort) });
relay({ host: "127.0.0.1", port: Number(wopiPort) }, { path: `${runDir}/wopi.sock` });

const engineEnv = { ...process.env };
delete engineEnv.ELECTRON_RUN_AS_NODE;
const engine = spawn(engineCommand[0], engineCommand.slice(1), {
  stdio: ["ignore", "inherit", "inherit"],
  env: engineEnv,
});
engine.on("error", (err) => {
  console.error(`[sandbox] could not start engine: ${err.message}`);
  process.exit(71);
});
engine.on("exit", (code, signal) => {
  console.error(`[sandbox] engine exited (code=${code} signal=${signal})`);
  process.exit(code ?? 72);
});
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(sig, () => engine.kill("SIGTERM"));
}

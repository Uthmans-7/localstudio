// Supervises the office engine (Collabora Online / LibreOffice core).
//
// The engine runs as an unprivileged child inside bubblewrap:
//   * own user, PID, IPC, UTS and NETWORK namespaces (loopback only),
//   * read-only view of /usr and the engine, no view of /home at all,
//   * one writable directory (jails, cache, sockets),
//   * coolwsd additionally confines each document process with Landlock.
// The app talks to it only through two Unix sockets (see sandbox/init.js).
"use strict";

const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");

const COOL_PORT_INSIDE = 9980;
const WOPI_PORT_INSIDE = 9981;
const SANDBOX_UID = 1001;
const START_TIMEOUT_MS = 90_000;

class EngineError extends Error {}

function which(cmd) {
  for (const dir of (process.env.PATH || "").split(":")) {
    const candidate = path.join(dir, cmd);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* keep looking */
    }
  }
  return null;
}

function run(cmd, args) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { maxBuffer: 16 << 20 }, (err, stdout, stderr) => {
      if (err) reject(new EngineError(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

class Engine {
  /**
   * @param {object} opts
   * @param {string} opts.engineDir  unpacked engine (contains usr/, opt/, etc/)
   * @param {string} opts.runDir     writable state directory (short path!)
   * @param {string} opts.nodeBinary binary that behaves as Node inside the sandbox
   * @param {string} opts.initScript path to sandbox/init.js
   * @param {(line: string) => void} [opts.log]
   */
  constructor(opts) {
    Object.assign(this, opts);
    this.log = opts.log || (() => {});
    this.child = null;
    this.proxy = null;
    this.port = 0;
    this.editorPath = "";
    this.version = "";
    this.onExit = null;
    this.stopping = false;
  }

  get wopiSocket() {
    return path.join(this.runDir, "wopi.sock");
  }

  /** Origin the renderer uses to reach the editor. */
  get origin() {
    return `http://127.0.0.1:${this.port}`;
  }

  /** Base URL the ENGINE uses to reach the app's WOPI host. */
  get wopiBaseInside() {
    return `http://127.0.0.1:${WOPI_PORT_INSIDE}`;
  }

  async prepare() {
    if (process.platform !== "linux") {
      throw new EngineError("The bundled engine currently supports Linux only.");
    }
    if (!fs.existsSync(path.join(this.engineDir, "usr/bin/coolwsd"))) {
      throw new EngineError("Office engine is not installed. Run: npm run fetch-engine");
    }
    if (Buffer.byteLength(this.wopiSocket) > 100) {
      throw new EngineError(`Engine state directory path is too long for a Unix socket: ${this.runDir}`);
    }
    this.bwrap = which("bwrap");
    if (!this.bwrap) {
      throw new EngineError(
        "bubblewrap (bwrap) is required to sandbox the office engine. " +
          "Install it with your package manager (package name: bubblewrap)."
      );
    }
    for (const dir of ["child-roots", "cache"]) {
      fs.rmSync(path.join(this.runDir, dir), { recursive: true, force: true });
      fs.mkdirSync(path.join(this.runDir, dir), { recursive: true });
    }
    fs.writeFileSync(
      path.join(this.runDir, "passwd"),
      `root:x:0:0:root:/:/usr/sbin/nologin\ncool:x:${SANDBOX_UID}:${SANDBOX_UID}:cool:/tmp:/usr/sbin/nologin\n`
    );
    fs.writeFileSync(path.join(this.runDir, "group"), `root:x:0:\ncool:x:${SANDBOX_UID}:\n`);
    fs.writeFileSync(path.join(this.runDir, "hosts"), "127.0.0.1 localhost\n");
    await this.ensureSystemplate();
  }

  /** The "systemplate" is a copy of the host libraries the document jails need. */
  async ensureSystemplate() {
    const dir = path.join(this.runDir, "systemplate");
    const stamp = path.join(dir, ".localstudio-stamp");
    const engineVersion = fs.readFileSync(path.join(this.engineDir, "VERSION"), "utf8").trim();
    let libcStamp = "";
    try {
      libcStamp = String(fs.statSync("/usr/lib/x86_64-linux-gnu/libc.so.6").mtimeMs);
    } catch {
      /* non-multiarch layout: engine version alone decides */
    }
    const want = `${engineVersion}|${libcStamp}`;
    if (fs.existsSync(stamp) && fs.readFileSync(stamp, "utf8") === want) return;
    this.log("preparing engine system template (first run, ~10 s)");
    fs.rmSync(dir, { recursive: true, force: true });
    await run("bash", [
      path.join(this.engineDir, "usr/bin/coolwsd-systemplate-setup"),
      dir,
      path.join(this.engineDir, "opt/collaboraoffice"),
    ]);
    fs.writeFileSync(stamp, want);
  }

  bwrapArgs(uiOrigin) {
    const E = "/opt/localstudio-engine";
    const R = "/run/localstudio";
    const args = [
      "--unshare-user", "--uid", String(SANDBOX_UID), "--gid", String(SANDBOX_UID),
      "--unshare-net", "--unshare-pid", "--unshare-ipc", "--unshare-uts",
      "--die-with-parent", "--new-session", "--clearenv",
      "--setenv", "PATH", "/usr/bin:/bin",
      "--setenv", "HOME", "/tmp",
      "--setenv", "LANG", "C.UTF-8",
      "--setenv", "ELECTRON_RUN_AS_NODE", "1",
      "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/run",
      "--ro-bind", "/usr", "/usr",
    ];
    for (const link of ["/bin", "/sbin", "/lib", "/lib64", "/lib32", "/libx32"]) {
      try {
        const stat = fs.lstatSync(link);
        if (stat.isSymbolicLink()) args.push("--symlink", fs.readlinkSync(link), link);
        else args.push("--ro-bind", link, link);
      } catch {
        /* not present on this distro */
      }
    }
    // /etc/ssl is needed only because coolwsd refuses to start without a CA
    // bundle; the sandbox has no network to use it on.
    for (const etc of ["fonts", "ld.so.cache", "ld.so.conf", "ld.so.conf.d", "localtime", "alternatives", "ssl"]) {
      if (fs.existsSync(`/etc/${etc}`)) args.push("--ro-bind", `/etc/${etc}`, `/etc/${etc}`);
    }
    const nodeDir = path.dirname(this.nodeBinary);
    args.push(
      "--ro-bind", path.join(this.runDir, "passwd"), "/etc/passwd",
      "--ro-bind", path.join(this.runDir, "group"), "/etc/group",
      "--ro-bind", path.join(this.runDir, "hosts"), "/etc/hosts",
      "--ro-bind", this.engineDir, E,
      "--ro-bind", nodeDir, "/opt/localstudio-node",
      "--ro-bind", this.initScript, "/opt/localstudio-init.js",
      "--bind", this.runDir, R,
      "--chdir", R,
      `/opt/localstudio-node/${path.basename(this.nodeBinary)}`,
      "/opt/localstudio-init.js", R, String(COOL_PORT_INSIDE), String(WOPI_PORT_INSIDE),
      `${E}/usr/bin/coolwsd`,
      `--config-file=${E}/etc/coolwsd/coolwsd.xml`,
      `--port=${COOL_PORT_INSIDE}`,
      `--lo-template-path=${E}/opt/collaboraoffice`,
      `--o:sys_template_path=${R}/systemplate`,
      `--o:child_root_path=${R}/child-roots`,
      `--o:file_server_root_path=${E}/usr/share/coolwsd`,
      `--o:cache_files.path=${R}/cache`,
      "--o:mount_jail_tree=false",
      // Go straight to Landlock for per-document isolation. The default order
      // (mount namespace, then a capability helper) cannot work inside an
      // unprivileged sandbox, and falling through it leaves the engine with
      // too few spare document processes for ~20 s after start.
      "--o:security.capabilities=false",
      "--o:ssl.enable=false",
      "--o:ssl.termination=false",
      "--o:net.listen=loopback",
      "--o:net.proto=IPv4",
      `--o:logging.level=${process.env.LOCALSTUDIO_ENGINE_LOG || "warning"}`,
      "--o:admin_console.enable=false",
      "--o:storage.wopi.host[0]=127.0.0.1",
      "--o:net.post_allow.host[0]=127.0.0.1",
      "--o:net.lok_allow.host[0]=localhost-disabled.invalid",
      `--o:net.content_security_policy=frame-ancestors ${uiOrigin};`,
      "--o:security.enable_macros_execution=false",
      "--o:fetch_update_check=0",
      "--o:allow_update_popup=false",
      "--o:welcome.enable=false",
      "--o:num_prespawn_children=2",
      "--o:per_document.idle_timeout_secs=86400",
      "--o:per_view.idle_timeout_secs=86400"
    );
    return args;
  }

  /** Open the host-side port. Its number stays stable across engine restarts. */
  async listen(preferredPort = 0) {
    if (this.proxy) return;
    try {
      await this.startProxy(preferredPort);
    } catch (err) {
      if (err.code !== "EADDRINUSE" || !preferredPort) throw err;
      await this.startProxy(0);
    }
  }

  /** Start the engine and resolve once it answers on the host-side port. */
  async start(uiOrigin) {
    await this.listen();
    await this.prepare();
    fs.rmSync(path.join(this.runDir, "cool.sock"), { force: true });
    this.stopping = false;
    this.child = spawn(this.bwrap, this.bwrapArgs(uiOrigin), {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const tail = [];
    const onData = (chunk) => {
      for (const line of chunk.toString().split("\n")) {
        if (!line || (!process.env.LOCALSTUDIO_ENGINE_LOG && / (TRC|DBG|INF) /.test(line))) continue;
        tail.push(line);
        if (tail.length > 40) tail.shift();
        this.log(line.slice(0, 400));
      }
    };
    this.child.stdout.on("data", onData);
    this.child.stderr.on("data", onData);
    let exited = null;
    this.child.on("exit", (code, signal) => {
      exited = { code, signal };
      this.child = null;
      if (!this.stopping && this.onExit) this.onExit(code, signal, tail.join("\n"));
    });
    this.child.on("error", (err) => {
      exited = { code: -1, signal: null, error: err };
    });

    const deadline = Date.now() + START_TIMEOUT_MS;
    for (;;) {
      if (exited) {
        throw new EngineError(`Office engine failed to start.\n${tail.slice(-8).join("\n")}`);
      }
      const caps = await this.get("/hosting/capabilities").catch(() => null);
      if (caps && caps.status === 200) {
        this.version = JSON.parse(caps.body).productVersion || "";
        break;
      }
      if (Date.now() > deadline) {
        await this.stop();
        throw new EngineError("Office engine did not become ready in time.");
      }
      await new Promise((r) => setTimeout(r, 300));
    }
    const discovery = await this.get("/hosting/discovery");
    const match = /urlsrc="https?:\/\/[^/"]+(\/browser\/[^"?]+\/cool\.html)\?/.exec(discovery.body);
    if (!match) throw new EngineError("Engine discovery did not list an editor URL.");
    this.editorPath = match[1];
  }

  /** Loopback TCP port -> engine Unix socket, for the renderer's iframe. */
  startProxy(port) {
    return new Promise((resolve, reject) => {
      this.proxy = net.createServer((client) => {
        const upstream = net.connect({ path: path.join(this.runDir, "cool.sock") });
        const close = () => {
          client.destroy();
          upstream.destroy();
        };
        client.on("error", close);
        upstream.on("error", close);
        client.on("close", close);
        upstream.on("close", close);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      this.proxy.once("error", (err) => {
        this.proxy = null;
        reject(err);
      });
      this.proxy.listen(port, "127.0.0.1", () => {
        this.port = this.proxy.address().port;
        resolve();
      });
    });
  }

  get(urlPath) {
    return new Promise((resolve, reject) => {
      const req = http.get({ host: "127.0.0.1", port: this.port, path: urlPath, timeout: 5000 }, (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString() }));
      });
      req.on("timeout", () => req.destroy(new Error("timeout")));
      req.on("error", reject);
    });
  }

  /** Convert a buffer with the engine (used for "export to PDF" fallbacks and tests). */
  convert(buffer, fileName, targetExt, onRequest) {
    return new Promise((resolve, reject) => {
      const boundary = `----localstudio${Date.now().toString(16)}`;
      const head = Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="data"; filename="${fileName.replace(/["\r\n]/g, "_")}"\r\n` +
          "Content-Type: application/octet-stream\r\n\r\n"
      );
      const body = Buffer.concat([head, buffer, Buffer.from(`\r\n--${boundary}--\r\n`)]);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: this.port,
          method: "POST",
          path: `/cool/convert-to/${encodeURIComponent(targetExt)}`,
          headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": body.length },
          timeout: 300_000,
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            const out = Buffer.concat(chunks);
            if (res.statusCode === 200 && out.length) resolve(out);
            else reject(new EngineError(`The engine could not convert this file (HTTP ${res.statusCode}).`));
          });
        }
      );
      if (onRequest) onRequest(req); // lets the caller abort a long conversion
      req.on("timeout", () => req.destroy(new EngineError("Conversion timed out.")));
      req.on("error", reject);
      req.end(body);
    });
  }

  async stop() {
    this.stopping = true;
    if (this.proxy) {
      this.proxy.close();
      this.proxy = null;
    }
    const child = this.child;
    if (!child) return;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        resolve();
      }, 4000);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }
}

module.exports = { Engine, EngineError };

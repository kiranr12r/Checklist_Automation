/**
 * Local runner UI. Spawns existing npm scripts in the parent repo.
 * Does not change Playwright tests.
 */
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const PUBLIC = path.join(__dirname, "public");
const REPORTS = path.join(ROOT, "reports");
const AUTH = path.join(ROOT, "playwright", ".auth", "user.json");
const SECRETS = path.join(__dirname, ".local-secrets.json");
const PORT = Number(process.env.GUI_PORT || 3470);
const DEFAULT_APP_URL =
  "https://adatglobalqa.sharepoint.com/sites/AF1100115/SitePages/MyEngagements.aspx";
const DEFAULT_ENGAGEMENT = "APEX12-FSA-31-01-2027";

const SECTIONS = [
  "Client Acceptance or continuance",
  "Understanding the Entity, its business and the environment",
  "Service Organization",
  "Internal Audit Process",
  "Assessing Risk of Fraud",
  "Audit Strategy",
  "Audit Planning Memorandum",
  "Inventories",
  "Contingent Liabilities/Assets including litigations",
  "Segment Reporting",
  "Subsequent events",
  "Compliance with Disclosure Requirements in Ind AS",
  "Compliance with Standards on Auditing",
];

const job = {
  busy: false,
  kind: null,
  lastKind: null,
  status: "idle",
  lastAction: "Ready. Sign in, then run a comparison.",
  log: [],
  child: null,
  downloadHtml: null,
  stopped: false,
};

const sse = new Set();

function pushLog(line) {
  const text = String(line).replace(/\r/g, "");
  for (const part of text.split("\n")) {
    if (!part) continue;
    job.log.push(part);
    if (job.log.length > 800) job.log.splice(0, job.log.length - 800);
    const payload = `data: ${JSON.stringify({ type: "log", line: part })}\n\n`;
    for (const res of sse) res.write(payload);
  }
}

function loadSecrets() {
  try {
    const raw = JSON.parse(fs.readFileSync(SECRETS, "utf8"));
    return {
      appUrl: String(raw.appUrl || "").trim(),
      engagement: String(raw.engagement || "").trim(),
      email: String(raw.email || "").trim(),
      password: String(raw.password || ""),
    };
  } catch {
    return { appUrl: "", engagement: "", email: "", password: "" };
  }
}

function saveSecrets(data) {
  const prev = loadSecrets();
  const next = {
    appUrl: data.appUrl ?? prev.appUrl,
    engagement: data.engagement ?? prev.engagement,
    email: data.email ?? prev.email,
    password: data.password ?? prev.password,
  };
  fs.writeFileSync(SECRETS, JSON.stringify(next, null, 2), "utf8");
}

function readProgress() {
  try {
    return JSON.parse(fs.readFileSync(path.join(REPORTS, "progress.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Drop last run's 8 of 85 so a new compare does not flash old progress. */
function clearProgress() {
  try {
    fs.unlinkSync(path.join(REPORTS, "progress.json"));
  } catch {
    /* no file yet */
  }
}

function readHistory() {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(REPORTS, "run-history.json"), "utf8"));
    return Array.isArray(list) ? list.slice(0, 30) : [];
  } catch {
    return [];
  }
}

function appendHistory(entry) {
  const file = path.join(REPORTS, "run-history.json");
  const list = readHistory();
  list.unshift(entry);
  fs.mkdirSync(REPORTS, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(list.slice(0, 30), null, 2), "utf8");
}

function snapshot() {
  const saved = loadSecrets();
  const progress = readProgress();
  return {
    busy: job.busy,
    kind: job.kind,
    lastKind: job.lastKind,
    status: job.status,
    lastAction: job.lastAction,
    loggedIn: fs.existsSync(AUTH),
    latestReport: latestReportUrl(),
    datedReport: job.downloadHtml || datedReportUrl(),
    sections: SECTIONS,
    appUrl: saved.appUrl || DEFAULT_APP_URL,
    engagement: saved.engagement || DEFAULT_ENGAGEMENT,
    email: saved.email,
    password: saved.password,
    progress,
    history: readHistory(),
    log: job.log.slice(-200),
  };
}

function broadcastState() {
  const payload = `data: ${JSON.stringify({ type: "state", state: snapshot() })}\n\n`;
  for (const res of sse) res.write(payload);
}

function latestReportUrl() {
  if (!fs.existsSync(REPORTS)) return null;
  const files = fs.readdirSync(REPORTS).filter((f) => f.endsWith("-latest.html"));
  if (!files.length) return null;
  files.sort();
  return `/reports/${files[files.length - 1]}`;
}

function datedReportUrl() {
  if (!fs.existsSync(REPORTS)) return null;
  const files = fs
    .readdirSync(REPORTS)
    .filter((f) => /-\d{4}-\d{2}-\d{2}-\d{4}\.html$/.test(f))
    .map((f) => ({ f, t: fs.statSync(path.join(REPORTS, f)).mtimeMs }))
    .sort((a, b) => a.t - b.t);
  if (!files.length) return latestReportUrl();
  return `/reports/${files[files.length - 1].f}`;
}

function targetFrom(body) {
  const appUrl = String(body.appUrl || "").trim();
  const engagement = String(body.engagement || "").trim();
  if (!appUrl) {
    const err = new Error("Enter the My Engagements URL.");
    err.status = 400;
    throw err;
  }
  if (!engagement) {
    const err = new Error("Enter the engagement code.");
    err.status = 400;
    throw err;
  }
  return {
    ADAT_APP_URL: appUrl,
    ADAT_ENGAGEMENT: engagement,
  };
}

function runNpm(script, extraEnv = {}, extraArgs = []) {
  const args = ["run", script];
  if (script === "record") args.push("--", ...extraArgs);
  else args.push("--", "--reporter=line", ...extraArgs);
  return new Promise((resolve, reject) => {
    const child = spawn("npm", args, {
      cwd: ROOT,
      env: { ...process.env, ...extraEnv, FORCE_COLOR: "0" },
      shell: true,
      windowsHide: false,
    });
    job.child = child;
    child.stdout.on("data", (d) => pushLog(d.toString()));
    child.stderr.on("data", (d) => pushLog(d.toString()));
    child.on("error", (err) => {
      job.child = null;
      reject(err);
    });
    child.on("close", (code) => {
      job.child = null;
      if (job.stopped) reject(new Error("Stopped by you"));
      else if (code === 0) resolve();
      else reject(new Error(`${script} exited with code ${code}`));
    });
  });
}

function startJob(kind, fn) {
  if (job.busy) {
    const err = new Error("A run is already in progress");
    err.status = 409;
    throw err;
  }
  job.busy = true;
  job.stopped = false;
  job.kind = kind;
  job.lastKind = kind;
  job.status = "running";
  job.log = [];
  job.downloadHtml = null;
  broadcastState();
  Promise.resolve()
    .then(fn)
    .then(() => {
      job.status = "done";
      job.lastAction = `${kind} finished.`;
    })
    .catch((err) => {
      if (job.stopped) {
        job.status = "stopped";
        job.lastAction = "Stopped by you";
      } else {
        job.status = "failed";
        job.lastAction = err.message || String(err);
      }
      pushLog(job.lastAction);
    })
    .finally(() => {
      job.busy = false;
      job.kind = null;
      job.child = null;
      broadcastState();
    });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error("Invalid JSON"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(obj));
}

function contentType(file) {
  if (file.endsWith(".html")) return "text/html; charset=utf-8";
  if (file.endsWith(".js")) return "text/javascript; charset=utf-8";
  if (file.endsWith(".css")) return "text/css; charset=utf-8";
  if (file.endsWith(".json")) return "application/json; charset=utf-8";
  if (file.endsWith(".md")) return "text/markdown; charset=utf-8";
  if (file.endsWith(".png")) return "image/png";
  return "application/octet-stream";
}

function safeJoin(root, urlPath) {
  const decoded = decodeURIComponent(urlPath.split("?")[0]);
  const full = path.normalize(path.join(root, decoded.replace(/^\/+/, "")));
  if (!full.startsWith(root)) return null;
  return full;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);

  try {
    if (req.method === "GET" && url.pathname === "/api/state") {
      return send(res, 200, snapshot());
    }

    if (req.method === "GET" && url.pathname === "/api/events") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      });
      sse.add(res);
      res.write(`data: ${JSON.stringify({ type: "state", state: snapshot() })}\n\n`);
      req.on("close", () => sse.delete(res));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/clear-log") {
      job.log = [];
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && url.pathname === "/api/stop") {
      if (!job.busy || !job.child) {
        return send(res, 400, { error: "Nothing is running." });
      }
      job.stopped = true;
      job.lastAction = "Stopping…";
      const pid = job.child.pid;
      if (pid && process.platform === "win32") {
        spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { shell: true, windowsHide: true });
      } else if (job.child) {
        job.child.kill("SIGTERM");
      }
      broadcastState();
      return send(res, 202, snapshot());
    }

    if (req.method === "POST" && url.pathname === "/api/login") {
      const body = await readBody(req);
      const email = String(body.email || "").trim();
      const password = String(body.password || "");
      if (!email || !password) {
        return send(res, 400, { error: "Enter email and password." });
      }
      const target = targetFrom(body);
      saveSecrets({
        appUrl: target.ADAT_APP_URL,
        engagement: target.ADAT_ENGAGEMENT,
        email,
        password,
      });
      job.lastAction = "Signing in…";
      try {
        startJob("login", () =>
          runNpm("login", { ADAT_EMAIL: email, ADAT_PASSWORD: password, ...target }),
        );
        return send(res, 202, snapshot());
      } catch (err) {
        return send(res, err.status || 500, { error: err.message, ...snapshot() });
      }
    }

    if (req.method === "POST" && url.pathname === "/api/compare") {
      const body = await readBody(req);
      const target = targetFrom(body);
      saveSecrets({
        appUrl: target.ADAT_APP_URL,
        engagement: target.ADAT_ENGAGEMENT,
        email: String(body.email || "").trim() || undefined,
        password: body.password || undefined,
      });
      const resume = body.resume === true;
      const dryRun = body.dryRun === true;
      if (!resume) clearProgress();
      const scope = body.scope === "chosen" ? "chosen" : "all";
      const selected = Array.isArray(body.sections) ? body.sections.map(String) : [];
      if (scope === "chosen") {
        if (!selected.length) {
          return send(res, 400, { error: "Tick at least one section, or choose All checklists." });
        }
        const unknown = selected.filter((s) => !SECTIONS.includes(s));
        if (unknown.length) {
          return send(res, 400, { error: "Unknown section: " + unknown.join(", ") });
        }
      }
      job.lastAction = dryRun
        ? "Dry run — one checklist…"
        : scope === "all"
          ? "Running all checklists…"
          : `Running ${selected.length} section(s)…`;
      try {
        startJob("compare", async () => {
          const email = String(body.email || "").trim();
          const extra = {
            ...(resume ? { RESUME: "1" } : {}),
            ...(dryRun ? { DRY_RUN: "1" } : {}),
            ...(email ? { ADAT_EMAIL: email } : {}),
          };
          if (dryRun) pushLog("Dry run: one checklist only");
          if (resume) pushLog("Continue last run (RESUME=1)");
          else if (!dryRun) pushLog("Start from beginning");
          try {
            if (scope === "all") {
              pushLog("Starting full comparison (all checklists)");
              await runNpm("compare", { ...target, ...extra });
            } else if (dryRun) {
              pushLog(`Dry run in section: ${selected[0]}`);
              await runNpm("compare", { ...target, ...extra, SECTION: selected[0] });
            } else {
              for (const [i, section] of selected.entries()) {
                pushLog(`\n=== Section ${i + 1}/${selected.length}: ${section} ===`);
                await runNpm("compare", { ...target, ...extra, SECTION: section });
              }
            }
          } finally {
            const reportEnv = { ...target, ...extra };
            const prog = readProgress();
            if (scope === "chosen") {
              reportEnv.ADAT_REPORT_SECTIONS = JSON.stringify(dryRun ? [selected[0]] : selected);
            }
            if (dryRun && prog?.section) {
              reportEnv.ADAT_REPORT_SECTIONS = JSON.stringify([prog.section]);
              if (prog.checklist) reportEnv.ADAT_REPORT_CHECKLIST = prog.checklist;
            }
            try {
              await runNpm("report:html", reportEnv);
            } catch (err) {
              pushLog(`Could not rebuild HTML: ${err.message || err}`);
            }
            job.downloadHtml = datedReportUrl();
            if (job.downloadHtml) {
              pushLog(`HTML report: ${job.downloadHtml}`);
              appendHistory({
                at: new Date().toISOString(),
                html: job.downloadHtml,
                dryRun,
                sections: scope === "chosen" ? selected : ["all"],
                engagement: target.ADAT_ENGAGEMENT,
              });
            }
          }
          if (job.stopped) throw new Error("Stopped by you");
        });
        return send(res, 202, snapshot());
      } catch (err) {
        return send(res, err.status || 500, { error: err.message, ...snapshot() });
      }
    }

    if (req.method === "GET" && url.pathname.startsWith("/reports/")) {
      const file = safeJoin(REPORTS, url.pathname.slice("/reports".length));
      if (!file || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
        res.writeHead(404);
        return res.end("Not found");
      }
      const headers = { "Content-Type": contentType(file) };
      if (url.searchParams.get("download") === "1") {
        headers["Content-Disposition"] = `attachment; filename="${path.basename(file)}"`;
      }
      res.writeHead(200, headers);
      return fs.createReadStream(file).pipe(res);
    }

    let filePath = safeJoin(PUBLIC, url.pathname === "/" ? "/index.html" : url.pathname);
    if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isDirectory()) {
      filePath = path.join(filePath, "index.html");
    }
    if (!filePath || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
      res.writeHead(404);
      return res.end("Not found");
    }
    res.writeHead(200, { "Content-Type": contentType(filePath) });
    fs.createReadStream(filePath).pipe(res);
  } catch (err) {
    send(res, err.status || 500, { error: err.message || String(err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Client GUI: http://127.0.0.1:${PORT}`);
  console.log(`Playwright root: ${ROOT}`);
});

setInterval(() => {
  if (job.busy) broadcastState();
}, 2000);

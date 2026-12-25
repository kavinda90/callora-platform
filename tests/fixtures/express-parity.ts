/**
 * CAL-067 — run requests that do not fail through Express, with or without the
 * crash guard, and print what happened. Run by crash-guard-unit.test.ts, in a
 * process of its own so that "plain" is really unpatched.
 */
import express, { type RequestHandler } from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { guardApp } from "../../shared/src/observability/crashGuard";

const guarded = process.argv[2] === "guarded";
let ran: string[] = [];

const app = express();
const finish = guarded ? guardApp(app, "parity", () => ran.push("REPORTED")) : () => undefined;

const step =
  (label: string, then: (...args: Parameters<RequestHandler>) => unknown): RequestHandler =>
  (req, res, next) => {
    ran.push(label);
    return then(req, res, next) as void;
  };
const pass = (label: string) => step(label, (_q, _s, next) => next());
const send = (label: string, body = label) => step(label, (_q, res) => res.send(body));

app.get("/route/x", step("first", (_q, _s, next) => next("route")), send("skipped"));
app.get("/route/x", send("second", "second route"));

const inner = express.Router();
inner.get("/x", step("inside", (_q, _s, next) => next("router")));
inner.get("/x", send("skipped"));
app.use("/router", inner);
app.get("/router/x", send("outside"));

app.get("/sync", send("sync"));
app.get("/value", step("value", (_q, res) => {
  res.send("value");
  return 42;
}));
app.get("/returns-res", step("returns-res", (_q, res) => res.send("res")));
app.get("/returns-false", step("returns-false", (_q, _s, next) => {
  next();
  return false;
}), send("after-false"));
app.get("/thenable", step("thenable", (_q, res) => {
  res.send("thenable");
  return { then: (ok?: () => void) => ok?.() };
}));
app.get("/async", step("async", async (_q, res) => res.send("async")));
app.get("/later", step("later", async (_q, _s, next) => {
  await new Promise((r) => setTimeout(r, 5));
  next();
}), send("after-later"));
app.get("/async-route", step("async-route", async (_q, _s, next) => next("route")), send("skipped"));
app.get("/async-route", send("async-route-2"));

app.get("/recover", step("fails", (_q, _s, next) => next(new Error("x"))));
app.use("/recover", ((_err, _req, _res, next) => {
  ran.push("recovers");
  next();
}) as express.ErrorRequestHandler);
app.get("/recover", send("recovered"));

const params = express.Router();
params.param("id", (req, _res, next, id) => {
  ran.push(`param:${id}`);
  if (id === "skip") return next("route");
  next();
});
params.get("/:id", send("param-route"));
app.use("/param", params);
app.get("/param/:any", send("param-fallback"));

const sub = express();
sub.get("/x", pass("sub-first"));
app.use("/sub", sub);
app.get("/sub/x", send("after-sub"));

finish();

const requests = [
  "GET /route/x", "GET /router/x", "GET /sync", "GET /value", "GET /returns-res", "GET /returns-false",
  "GET /thenable", "GET /async", "GET /later", "GET /async-route", "GET /recover", "GET /param/1",
  "GET /param/skip", "GET /sub/x", "GET /missing", "HEAD /sync", "OPTIONS /sync", "DELETE /sync",
];

const server = http.createServer(app).listen(0, "127.0.0.1", async () => {
  const { port } = server.address() as AddressInfo;
  const results: Record<string, unknown> = {};
  for (const line of requests) {
    const [method, path] = line.split(" ");
    ran = [];
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, signal: AbortSignal.timeout(3000) });
    const headers = Object.fromEntries([...res.headers].filter(([k]) => !["date", "connection", "keep-alive"].includes(k)));
    results[line] = { status: res.status, body: await res.text(), headers, ran };
  }
  process.stdout.write(`${JSON.stringify(results)}\n`, () => process.exit(0));
});

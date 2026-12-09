// The PC's address: what you type → an origin the app can load, and a check that OpenAmika answers there.
//
// Only https works on a phone: the microphone needs a secure page, and OpenAmika itself listens on 127.0.0.1 only, so
// the way in is Tailscale Serve (Tailscale_Serve_OpenAmika.bat → https://<pc>.<tailnet>.ts.net:8447). The one http
// exception is localhost (a secure context too), which is what a developer's `adb reverse` setup uses.

export const SERVE_PORT = "8447";

export type Normalized =
  | { ok: true; origin: string }
  | { ok: false; error: "empty" | "http" | "invalid" };

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

export function normalizeAddress(input: string): Normalized {
  let v = input.trim().replace(/\/+$/, "");
  if (!v) return { ok: false, error: "empty" };
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(v);
  if (!hasScheme) v = "https://" + v;
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return { ok: false, error: "invalid" };
  }
  const host = u.hostname.toLowerCase();
  if (!host || /\s/.test(host)) return { ok: false, error: "invalid" };
  if (!hasScheme && LOCAL_HOSTS.has(host)) u.protocol = "http:";   // a local OpenAmika has no certificate
  if (u.protocol === "http:") {
    if (!LOCAL_HOSTS.has(host)) return { ok: false, error: "http" };
  } else if (u.protocol !== "https:") {
    return { ok: false, error: "invalid" };
  }
  let port = u.port;
  if (!port && u.protocol === "https:" && host.endsWith(".ts.net")) port = SERVE_PORT;
  return { ok: true, origin: `${u.protocol}//${host}${port ? ":" + port : ""}` };
}

/** What to show in the address field for a saved origin (the parts the app adds by itself are left out). */
export function displayAddress(origin: string): string {
  return origin.replace(/^https:\/\//, "").replace(new RegExp(`(\\.ts\\.net):${SERVE_PORT}$`), "$1");
}

export type Probe =
  | { ok: true }
  | { ok: false; error: "unreachable" | "not-openamika" | "timeout" };

/** GET /health: OpenAmika's speech gateway answers {"status": "ok", "app": …}. */
export async function probe(origin: string, timeoutMs = 7000): Promise<Probe> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const r = await fetch(origin + "/health", { signal: ctrl.signal, headers: { Accept: "application/json" } });
    if (!r.ok) return { ok: false, error: "not-openamika" };
    const body = await r.json().catch(() => null);
    return body && body.status === "ok" ? { ok: true } : { ok: false, error: "not-openamika" };
  } catch (e) {
    return { ok: false, error: ctrl.signal.aborted ? "timeout" : "unreachable" };
  } finally {
    clearTimeout(timer);
  }
}

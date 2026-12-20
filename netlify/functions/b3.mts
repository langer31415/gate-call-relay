// Button 3 relay: lets the Button 3 web page reach chip 1 from anywhere.
// Separate from Gate 2 (call.mts): its own routes, its own link key, its own mailbox store.
// Presses go through Sinric Pro ("Button 3 full" / "Button 3 partial" switched On).
// Settings wait in a mailbox (Netlify Blobs) that chip 1 collects over HTTPS; switching
// "Button 3 full" Off tells the chip to collect it straight away.
//
// Secrets live in Netlify environment variables, never in this public code:
//   SINRIC_API_KEY     - Sinric Pro API key (shared with Gate 2)
//   SETTINGS_CODE_B3   - the code for the Button 3 settings panel
// Phone: a Telnyx number's TeXML app points at /api/b3/call?ch=<link key>; allowed callers press "full".
// The page link key and the chip's token are only stored here as SHA-256 hashes.
import type { Config } from "@netlify/functions"
import { getStore } from "@netlify/blobs"
import { createHash, timingSafeEqual } from "node:crypto"

const DEVICES: Record<string, string> = {     // Sinric Pro device ids (not secret)
  full: "6b189ffa9ea140585cdea32f",           // "Button 3 full"
  part: "6b2432635034e9dd46293ec3",           // "Button 3 partial"
}
const LINK_HASH = "b0b5a952f101e2673b94bea91ba25e955d61f960a054e7fc2fc8c26e4bea41df"
const CHIP_HASH = "ab006bc090e2ce9cd4f64c1bdb989d2d2c30b6740067a81263fe6cffe15dd8e7"
// Phone calls to the Button 3 Telnyx number: only these callers press "full" (call is rejected, so it costs nothing)
const CALLERS = ["+447514196098", "+442082022277"]
const REJECT = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Reject reason="busy"/>
</Response>`

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "content-type",
}
const sha = (s: string) => createHash("sha256").update(s).digest("hex")
const sameHash = (s: string, h: string) => {
  const a = Buffer.from(sha(s), "hex"), b = Buffer.from(h, "hex")
  return a.length === b.length && timingSafeEqual(a, b)
}
const json = (o: unknown, status = 200) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...CORS } })
const store = () => getStore({ name: "button3", consistency: "strong" })
async function getJ<T>(key: string, fallback: T): Promise<T> {
  const v = await store().get(key, { type: "json" })
  return (v ?? fallback) as T
}
const setJ = (key: string, v: unknown) => store().setJSON(key, v)

async function sinric(which: string, state: "On" | "Off"): Promise<{ ok: boolean; msg: string }> {
  const key = process.env.SINRIC_API_KEY
  if (!key) return { ok: false, msg: "SINRIC_API_KEY is not set" }
  try {
    const r = await fetch(`https://api.sinric.pro/api/v1/devices/${DEVICES[which]}/action`, {
      method: "POST",
      headers: { "x-sinric-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ type: "request", action: "setPowerState", value: JSON.stringify({ state }) }),
      signal: AbortSignal.timeout(8000),
    })
    return { ok: r.ok, msg: (await r.text()).slice(0, 200) }
  } catch (e) { return { ok: false, msg: String(e) } }
}

async function chipOnline(): Promise<boolean> {
  if (Date.now() - (await getJ<number>("seen", 0)) < 150_000) return true
  const key = process.env.SINRIC_API_KEY
  if (!key) return false
  try {
    const r = await fetch(`https://api.sinric.pro/api/v1/devices/${DEVICES.full}`, { headers: { "x-sinric-api-key": key }, signal: AbortSignal.timeout(5000) })
    const j: any = await r.json()
    return !!(j?.device?.isOnline)
  } catch { return false }
}

type Reply = { id: string; msg: string; t: number }
async function addReplies(list: { id: string; msg: string }[]) {
  const now = Date.now()
  const all = await getJ<Reply[]>("replies", [])
  for (const x of list) all.push({ id: String(x.id).slice(0, 40), msg: String(x.msg).slice(0, 300), t: now })
  await setJ("replies", all.slice(-40))
}

function normalizeNum(s: string): string {
  let d = (s || "").replace(/\D/g, "")
  if (d.startsWith("00")) d = d.slice(2)
  else if (d.startsWith("0")) d = "44" + d.slice(1)
  return d.length >= 8 && d.length <= 15 ? "+" + d : ""
}
const mask = (n: string | null) => (n ? n.replace(/\d(?=\d{3})/g, "•") : "unknown")

async function press(which: string, source: string) {
  const id = "p" + Date.now().toString(36)
  const pids = await getJ<Record<string, string>>("pressIds", {})
  pids[which] = id
  await setJ("pressIds", pids)
  const r = await sinric(which, "On")
  console.log(`press ${which} (${source}) -> sinric ${r.ok ? "ok" : "FAILED " + r.msg}`)
  return { id, ok: r.ok, msg: r.ok ? "sent" : "Button 3 is offline or not reachable" }
}

// Telnyx TeXML webhook: https://eli-gate-call-relay.netlify.app/api/b3/call?ch=<Button 3 link key>
async function handleCall(req: Request, url: URL) {
  const ch = url.searchParams.get("ch") || ""
  let from = url.searchParams.get("From")
  if (req.method === "POST") { try { from = (await req.formData()).get("From")?.toString() ?? from } catch {} }
  if (!sameHash(ch, LINK_HASH)) console.log("b3 call with wrong channel key; caller", mask(from))
  else {
    const n = normalizeNum(from || "")
    if (!n || !CALLERS.includes(n)) console.log(`b3 call from ${mask(from)}: not allowed, ignored`)
    else { const r = await press("full", "phone " + mask(n)); console.log(`b3 call from ${mask(n)}: ${r.ok ? "press sent" : r.msg}`) }
  }
  return new Response(REJECT, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } })
}

async function checkCode(code: string): Promise<"ok" | "badcode" | "locked"> {
  const lock = await getJ<{ bad: number; until: number }>("lock", { bad: 0, until: 0 })
  if (lock.until > Date.now()) return "locked"
  const real = process.env.SETTINGS_CODE_B3 || ""
  if (real && code === real) { if (lock.bad) await setJ("lock", { bad: 0, until: 0 }); return "ok" }
  lock.bad++
  if (lock.bad >= 5) { await setJ("lock", { bad: 0, until: Date.now() + 10 * 60_000 }); return "locked" }
  await setJ("lock", lock)
  return "badcode"
}

// Commands the chip understands (the relay has already checked the code):
//   get | move full|part <angle> | test full|part <rest> <press> | save full|part <rest> <press> | reset full|part
//   dance | stopdance   (arms take turns, always stopping short of a press)
async function handleCfg(line: string) {
  const id = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
  line = line.trim().replace(/\s+/g, " ")
  const ok = /^(get|dance|stopdance|move (full|part) \d{1,3}|(test|save) (full|part) \d{1,3} \d{1,3}|reset (full|part))$/
  if (!ok.test(line)) return { id, replies: ["error Unknown command"], queued: false }
  const replies: string[] = []
  if (line === "get") { const v = await getJ<string>("values", ""); if (v) replies.push(v) }
  const queue = await getJ<{ id: string; c: string }[]>("queue", [])
  queue.push({ id, c: line })
  await setJ("queue", queue.slice(-20))
  const r = await sinric("full", "Off")            // wake the chip: collect the mailbox now
  if (!r.ok) console.log("mailbox poke failed:", r.msg)
  return { id, replies, queued: true }
}

async function handleChip(body: any) {
  if (!body || typeof body.t !== "string" || !sameHash(body.t, CHIP_HASH)) return json({ error: "forbidden" }, 403)
  await setJ("seen", Date.now())
  if (typeof body.values === "string") await setJ("values", body.values.slice(0, 80))
  if (Array.isArray(body.replies) && body.replies.length) {
    const pids = await getJ<Record<string, string>>("pressIds", {})
    await addReplies(body.replies.slice(0, 20).map((x: any) => {
      const id = String(x.id)
      return { id: id.startsWith("press_") ? (pids[id.slice(6)] || id) : id, msg: String(x.msg) }
    }))
  }
  const queue = await getJ<{ id: string; c: string }[]>("queue", [])
  if (queue.length) await setJ("queue", [])
  return json({ cmds: queue })
}

export default async (req: Request) => {
  const url = new URL(req.url)
  const route = url.pathname.replace(/\/+$/, "")
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })
  if (route === "/api/b3/call") return handleCall(req, url)
  let body: any = {}
  if (req.method === "POST") { try { body = await req.json() } catch { body = {} } }

  if (route === "/api/b3/chip") return handleChip(body)

  const k = String(body.k ?? url.searchParams.get("k") ?? "")
  if (!sameHash(k, LINK_HASH)) return json({ error: "This link is incomplete. Ask for the full Button 3 link." }, 403)

  if (route === "/api/b3/press" && req.method === "POST") {
    const which = String(body.b ?? url.searchParams.get("b") ?? "")
    if (!DEVICES[which]) return json({ ok: false, msg: "Unknown button" }, 400)
    const r = await press(which, "web page")
    return json(r, r.ok ? 200 : 502)
  }

  if (route === "/api/b3/status") {
    const since = Number(url.searchParams.get("since") || 0)
    const replies = (await getJ<Reply[]>("replies", [])).filter((r) => r.t > since)
    return json({ online: await chipOnline(), now: Date.now(), replies })
  }

  if (route === "/api/b3/cfg" && req.method === "POST") {
    const c = await checkCode(String(body.code || ""))
    if (c !== "ok") return json({ id: "", replies: [c], queued: false })
    return json(await handleCfg(String(body.cmd || "get").slice(0, 60)))
  }
  return json({ error: "not found" }, 404)
}

export const config: Config = {
  path: ["/api/b3/press", "/api/b3/status", "/api/b3/cfg", "/api/b3/chip", "/api/b3/call"],
  method: ["GET", "POST", "OPTIONS"],
}

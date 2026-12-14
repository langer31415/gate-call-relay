// Gate 2 relay: the only way the red-button page and phone calls reach chip 2.
// Chip 2 is connected to Sinric Pro (normal secure web traffic on port 443), and this
// function tells Sinric Pro to switch "Gate 2" on (= press the remote) or off (= "check your mailbox").
// Settings commands wait in a small mailbox (Netlify Blobs) that the chip collects over HTTPS.
//
// Secrets live in Netlify environment variables, never in this public code:
//   SINRIC_API_KEY  - Sinric Pro API key
//   SETTINGS_CODE   - the code for the settings panel
// The page link key and the chip's token are only stored here as SHA-256 hashes.
import type { Config } from "@netlify/functions"
import { getStore } from "@netlify/blobs"
import { createHash, timingSafeEqual } from "node:crypto"

const DEVICE_ID = "6b2034d49ea140585ceb0b3f" // Sinric Pro device "Gate 2" (not secret)
const LINK_HASH = "6f7787872b650d2f1e131e1cea040340b7bebf232ffd74a485780cb3944cde1c"
const CHIP_HASH = "678e3bad08e89a3af5384ac1e32b47f1e432139ff65627d6af9af467aa9fa5a5"
const DEFAULT_NUMS = "+447514196098"
const MAX_NUMS = 20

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
const mask = (n: string | null) => (n ? n.replace(/\d(?=\d{3})/g, "•") : "unknown")
const store = () => getStore({ name: "gate2", consistency: "strong" })

async function getJ<T>(key: string, fallback: T): Promise<T> {
  const v = await store().get(key, { type: "json" })
  return (v ?? fallback) as T
}
const setJ = (key: string, v: unknown) => store().setJSON(key, v)

function normalizeNum(s: string): string {
  let d = (s || "").replace(/\D/g, "")
  if (d.startsWith("00")) d = d.slice(2)
  else if (d.startsWith("0")) d = "44" + d.slice(1)
  return d.length >= 8 && d.length <= 15 ? "+" + d : ""
}

// ---------- Sinric Pro ----------
async function sinric(state: "On" | "Off"): Promise<{ ok: boolean; msg: string }> {
  const key = process.env.SINRIC_API_KEY
  if (!key) return { ok: false, msg: "SINRIC_API_KEY is not set" }
  try {
    const r = await fetch(`https://api.sinric.pro/api/v1/devices/${DEVICE_ID}/action`, {
      method: "POST",
      headers: { "x-sinric-api-key": key, "content-type": "application/json" },
      body: JSON.stringify({ type: "request", action: "setPowerState", value: JSON.stringify({ state }) }),
      signal: AbortSignal.timeout(8000),
    })
    const t = await r.text()
    return { ok: r.ok, msg: t.slice(0, 200) }
  } catch (e) {
    return { ok: false, msg: String(e) }
  }
}

async function chipOnline(): Promise<boolean> {
  const seen = await getJ<number>("seen", 0)
  if (Date.now() - seen < 150_000) return true          // chip checked in within the last 2.5 minutes
  const key = process.env.SINRIC_API_KEY
  if (!key) return false
  try {
    const r = await fetch(`https://api.sinric.pro/api/v1/devices/${DEVICE_ID}`, {
      headers: { "x-sinric-api-key": key }, signal: AbortSignal.timeout(5000),
    })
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

async function pressGate(source: string): Promise<{ id: string; ok: boolean; msg: string }> {
  const id = "p" + Date.now().toString(36)
  await setJ("pressId", id)
  const r = await sinric("On")
  console.log(`press (${source}) -> sinric ${r.ok ? "ok" : "FAILED"} ${r.ok ? "" : r.msg}`)
  return { id, ok: r.ok, msg: r.ok ? "sent" : "Gate is offline or not reachable" }
}

// ---------- settings ----------
async function checkCode(code: string): Promise<"ok" | "badcode" | "locked"> {
  const lock = await getJ<{ bad: number; until: number }>("lock", { bad: 0, until: 0 })
  if (lock.until > Date.now()) return "locked"
  const real = process.env.SETTINGS_CODE || ""
  if (real && code === real) {
    if (lock.bad) await setJ("lock", { bad: 0, until: 0 })
    return "ok"
  }
  lock.bad++
  if (lock.bad >= 5) { await setJ("lock", { bad: 0, until: Date.now() + 10 * 60_000 }); return "locked" }
  await setJ("lock", lock)
  return "badcode"
}

async function handleCfg(cmdLine: string): Promise<{ id: string; replies: string[]; queued: boolean }> {
  const id = "c" + Date.now().toString(36) + Math.random().toString(36).slice(2, 5)
  const [cmd, ...rest] = cmdLine.trim().split(/\s+/)
  const arg = rest.join(" ")
  let nums = await getJ<string>("nums", DEFAULT_NUMS)

  if (cmd === "nums") return { id, replies: ["nums " + nums], queued: false }
  if (cmd === "addnum" || cmd === "delnum") {
    const n = normalizeNum(arg)
    if (!n) return { id, replies: ["error That doesn't look like a phone number"], queued: false }
    let list = nums ? nums.split(",") : []
    if (cmd === "addnum") {
      if (!list.includes(n)) {
        if (list.length >= MAX_NUMS) return { id, replies: ["error List is full (20 numbers)"], queued: false }
        list.push(n)
      }
    } else list = list.filter((x) => x !== n)
    nums = list.join(",")
    await setJ("nums", nums)
    return { id, replies: ["nums " + nums], queued: false }
  }

  const allowed = /^(get|move \d{1,3}|test \d{1,3} \d{1,3} \d{2,4}|save \d{1,3} \d{1,3} \d{2,4}|reset|light [01]|dance|stopdance)$/
  const line = [cmd, ...rest].join(" ")
  if (!allowed.test(line)) return { id, replies: ["error Unknown command"], queued: false }

  const replies: string[] = []
  if (cmd === "get") {
    replies.push("nums " + nums)
    const v = await getJ<{ values?: string; light?: string }>("values", {})
    if (v.values) replies.push(v.values)
    if (v.light) replies.push(v.light)
  }
  const queue = await getJ<{ id: string; c: string }[]>("queue", [])
  queue.push({ id, c: line })
  await setJ("queue", queue.slice(-20))
  const r = await sinric("Off")                 // tells the chip to collect its mailbox now
  if (!r.ok) console.log("mailbox poke failed:", r.msg)
  return { id, replies, queued: true }
}

// ---------- phone calls (Telnyx) ----------
async function handleCall(req: Request, url: URL) {
  const ch = url.searchParams.get("ch") || ""
  let from = url.searchParams.get("From")
  if (req.method === "POST") {
    try { from = (await req.formData()).get("From")?.toString() ?? from } catch {}
  }
  if (!sameHash(ch, LINK_HASH)) {
    console.log("call with wrong channel key; caller", mask(from))
  } else {
    const n = normalizeNum(from || "")
    const nums = (await getJ<string>("nums", DEFAULT_NUMS)).split(",")
    if (!n || !nums.includes(n)) {
      console.log(`call from ${mask(from)}: not on the allowed list, ignored`)
    } else {
      const r = await pressGate("phone " + mask(n))
      console.log(`call from ${mask(n)}: ${r.ok ? "press sent" : r.msg}`)
    }
  }
  return new Response(REJECT, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } })
}

// ---------- chip mailbox ----------
async function handleChip(body: any) {
  if (!body || typeof body.t !== "string" || !sameHash(body.t, CHIP_HASH)) return json({ error: "forbidden" }, 403)
  await setJ("seen", Date.now())
  if (typeof body.values === "string" || typeof body.light === "string") {
    const v = await getJ<{ values?: string; light?: string }>("values", {})
    if (typeof body.values === "string") v.values = body.values.slice(0, 60)
    if (typeof body.light === "string") v.light = body.light.slice(0, 20)
    await setJ("values", v)
  }
  if (Array.isArray(body.replies) && body.replies.length) {
    // press results come back with id "press" and are tagged with the latest press id
    const pid = await getJ<string>("pressId", "")
    await addReplies(body.replies.slice(0, 20).map((x: any) => ({
      id: x.id === "press" ? pid : String(x.id), msg: String(x.msg),
    })))
  }
  const queue = await getJ<{ id: string; c: string }[]>("queue", [])
  if (queue.length) await setJ("queue", [])
  return json({ cmds: queue })
}

export default async (req: Request) => {
  const url = new URL(req.url)
  const route = url.pathname.replace(/\/+$/, "")
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS })

  if (route === "/api/call") return handleCall(req, url)

  let body: any = {}
  if (req.method === "POST") { try { body = await req.json() } catch { body = {} } }

  if (route === "/api/chip") return handleChip(body)

  const k = String(body.k ?? url.searchParams.get("k") ?? "")
  if (!sameHash(k, LINK_HASH)) return json({ error: "This link is incomplete. Ask for the full gate link." }, 403)

  if (route === "/api/press" && req.method === "POST") {
    const r = await pressGate("red button")
    return json(r, r.ok ? 200 : 502)
  }

  if (route === "/api/status") {
    const since = Number(url.searchParams.get("since") || 0)
    const replies = (await getJ<Reply[]>("replies", [])).filter((r) => r.t > since)
    return json({ online: await chipOnline(), now: Date.now(), replies })
  }

  if (route === "/api/cfg" && req.method === "POST") {
    const c = await checkCode(String(body.code || ""))
    if (c !== "ok") return json({ id: "", replies: [c], queued: false })
    return json(await handleCfg(String(body.cmd || "get").slice(0, 60)))
  }

  return json({ error: "not found" }, 404)
}

export const config: Config = {
  path: ["/api/call", "/api/press", "/api/status", "/api/cfg", "/api/chip"],
  method: ["GET", "POST", "OPTIONS"],
}

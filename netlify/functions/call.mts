// Phone-call relay for the gate opener (chip 2).
// Telnyx calls this URL when someone rings the gate number. We:
//   1. send "call <caller number>" to the ESP32 over MQTT (same channel the red-button page uses);
//      the chip only opens the gate if that number is on its allowed list (managed in the website settings)
//   2. reply with TeXML <Reject> so the call is never answered (caller isn't charged).
// The private channel key is passed in the URL (?ch=...) set in the Telnyx app,
// so no secret is stored in this code.
import type { Config } from "@netlify/functions"
import mqtt from "mqtt"

const REJECT = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
    <Reject reason="busy"/>
</Response>`

const mask = (n: string | null) => (n ? n.replace(/\d(?=\d{3})/g, "•") : "unknown")

function pressGate(ch: string, from: string): Promise<string> {
  return new Promise((resolve) => {
    const topic = "gp2/" + ch
    let done = false
    const finish = (result: string) => {
      if (done) return
      done = true
      clearTimeout(hard)
      try { client.end(true) } catch {}
      resolve(result)
    }
    const hard = setTimeout(() => finish("timeout"), 5000)
    const client = mqtt.connect("mqtt://broker.hivemq.com:1883", {
      clientId: "gate-relay-" + Math.random().toString(16).slice(2, 10),
      clean: true,
      connectTimeout: 4000,
      reconnectPeriod: 0,
    })
    client.on("error", (e) => finish("error: " + e.message))
    client.on("message", (_t, buf) => {
      const m = buf.toString()
      if (m === "pressed" || m === "cooldown" || m === "denied") finish(m)
    })
    client.on("connect", () => {
      client.subscribe(topic + "/status", { qos: 1 }, () => {
        client.publish(topic, "call " + from, { qos: 1 }, (err) => {
          if (err) return finish("publish error: " + err.message)
          setTimeout(() => finish("sent, no reply"), 2500)   // wait briefly for the chip's answer
        })
      })
    })
  })
}

export default async (req: Request) => {
  const url = new URL(req.url)
  const ch = url.searchParams.get("ch") || ""
  let from = url.searchParams.get("From")
  if (req.method === "POST") {
    try { from = (await req.formData()).get("From")?.toString() ?? from } catch {}
  }

  if (!/^[0-9a-f]{32}$/.test(ch)) {
    console.log("invalid channel; caller", mask(from))
  } else {
    const result = await pressGate(ch, (from || "unknown").replace(/[^0-9+]/g, "").slice(0, 20) || "unknown")
    console.log(`call from ${mask(from)} -> channel ${ch.slice(0, 4)}…: ${result}`)
  }
  return new Response(REJECT, { status: 200, headers: { "content-type": "text/xml; charset=utf-8" } })
}

export const config: Config = { path: "/api/call", method: ["GET", "POST"] }

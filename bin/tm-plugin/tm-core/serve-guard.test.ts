import { assertEquals } from "jsr:@std/assert"
import { isOwnRequest } from "./serve-guard.ts"

const own = (h: Record<string, string>) => isOwnRequest(new Headers(h), 7373)

Deno.test("[serve] page loads, curl and the server's own pages are answered", () => {
  assertEquals(own({ Host: "localhost:7373" }), true)
  assertEquals(own({ Host: "127.0.0.1:7373" }), true)
  assertEquals(own({ Host: "localhost:7373", Origin: "http://localhost:7373" }), true)
})

Deno.test("[serve] another website is refused, also other local ports and opaque origins", () => {
  for (const Origin of ["https://example.com", "http://localhost:3000", "http://localhost:7373.example.com", "https://localhost:7373", "null"]) {
    assertEquals(own({ Host: "localhost:7373", Origin }), false, Origin)
  }
})

Deno.test("[serve] a DNS name rebound to this machine is refused", () => {
  assertEquals(own({ Host: "example.com:7373" }), false)
  assertEquals(own({ Host: "example.com:7373", Origin: "http://example.com:7373" }), false)
  assertEquals(own({ Host: "localhost" }), false)
  assertEquals(own({}), false)
})

// tm-core/serve-guard.ts — which requests tm serve answers at all.
// The dashboard carries the access token, so only the server's own pages may read it:
// a foreign Origin is another website, a foreign Host is a DNS name rebound to this machine.

const LOCAL_NAMES = ["localhost", "127.0.0.1", "[::1]"]

export function isLocalHost(host: string | null, port: number): boolean {
  return host !== null && LOCAL_NAMES.some(n => host.toLowerCase() === `${n}:${port}`)
}

// Browsers leave Origin out of plain page loads, and so do curl and the CLI
export function isOwnRequest(headers: Headers, port: number): boolean {
  const host = headers.get("Host")
  if (!isLocalHost(host, port)) return false
  const origin = headers.get("Origin")
  return origin === null || origin.toLowerCase() === `http://${host!.toLowerCase()}`
}

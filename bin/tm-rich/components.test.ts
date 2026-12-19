// bin/tm-rich/components.test.ts — Preact component tests via linkedom
// Run: deno test bin/tm-rich/components.test.ts --allow-net

// Set up DOM globals before importing Preact/components
import { parseHTML } from "npm:linkedom@0.18"

const { document, Node, NodeFilter, HTMLElement, DocumentFragment, MutationObserver } = parseHTML("<html><body></body></html>")

// @ts-ignore — polyfill globals for Preact
globalThis.document = document
// @ts-ignore
globalThis.Node = Node
// @ts-ignore
globalThis.NodeFilter = NodeFilter
// @ts-ignore
globalThis.HTMLElement = HTMLElement
// @ts-ignore
globalThis.DocumentFragment = DocumentFragment
// @ts-ignore
globalThis.MutationObserver = MutationObserver
// @ts-ignore
globalThis.window = { innerWidth: 1024, innerHeight: 768, getSelection: () => null }
// @ts-ignore
globalThis.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0)

import { h, render } from "npm:preact@10"
import { signal } from "npm:@preact/signals@1"
import { assertEquals, assertMatch, assertExists } from "jsr:@std/assert"

// ── helpers ───────────────────────────────────────────────────────────────────

// deno-lint-ignore no-explicit-any
function mount(vnode: any): Element {
  const el = document.createElement("div")
  document.body.appendChild(el)
  render(vnode, el)
  return el
}

function unmount(el: Element) {
  render(null, el)
  el.remove()
}

// ── ThreadCard ────────────────────────────────────────────────────────────────

import { ThreadCard, Msg } from "./components.ts"
import type { RichThread } from "./components.ts"

const OPEN_THREAD: RichThread = {
  id: "t-001",
  status: "open",
  section: "step-1",
  quote: "some important text here",
  qHead: "some important",
  msgs: [
    { role: "user",   ts: "2026-12-18 10:00", text: "Should this throw?" },
    { role: "claude", ts: "2026-12-18 10:01", text: "Yes, it should throw." },
  ],
}

const RESOLVED_THREAD: RichThread = {
  ...OPEN_THREAD,
  id: "t-002",
  status: "resolved",
}

Deno.test("Msg renders role and text", () => {
  const el = mount(h(Msg, { m: OPEN_THREAD.msgs[0] }))
  assertMatch(el.innerHTML, /Should this throw/)
  assertMatch(el.innerHTML, /msg-avatar/)
  unmount(el)
})

Deno.test("Msg renders claude avatar for claude role", () => {
  const el = mount(h(Msg, { m: OPEN_THREAD.msgs[1] }))
  assertMatch(el.innerHTML, /claude/)
  unmount(el)
})

Deno.test("ThreadCard renders quote in header", () => {
  const threads = signal([OPEN_THREAD])
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: signal(null), tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertMatch(el.innerHTML, /some important text here/)
  assertMatch(el.innerHTML, /thread-header/)
  unmount(el)
})

Deno.test("ThreadCard renders all messages", () => {
  const threads = signal([OPEN_THREAD])
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: signal(null), tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertMatch(el.innerHTML, /Should this throw/)
  assertMatch(el.innerHTML, /Yes, it should throw/)
  unmount(el)
})

Deno.test("ThreadCard shows reply input for open thread", () => {
  const threads = signal([OPEN_THREAD])
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: signal(null), tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertMatch(el.innerHTML, /thread-reply/)
  assertMatch(el.innerHTML, /Reply/)
  unmount(el)
})

Deno.test("ThreadCard hides reply input for resolved thread", () => {
  const threads = signal([RESOLVED_THREAD])
  const el = mount(h(ThreadCard, { t: RESOLVED_THREAD, threads, activeThread: signal(null), tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  // collapsed by default for resolved — thread-reply inside collapsed block
  assertMatch(el.innerHTML, /collapsed/)
  unmount(el)
})

Deno.test("ThreadCard shows open status badge", () => {
  const threads = signal([OPEN_THREAD])
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: signal(null), tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertMatch(el.innerHTML, /thread-status/)
  assertMatch(el.innerHTML, /open/)
  unmount(el)
})

Deno.test("ThreadCard is highlighted when it is the active thread", () => {
  const threads = signal([OPEN_THREAD])
  const active = signal<string | null>("t-001")
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: active, tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertMatch(el.innerHTML, /active-thread/)
  unmount(el)
})

Deno.test("ThreadCard is not highlighted when different thread is active", () => {
  const threads = signal([OPEN_THREAD])
  const active = signal<string | null>("t-999")
  const el = mount(h(ThreadCard, { t: OPEN_THREAD, threads, activeThread: active, tmOrigin: "", tmToken: "", taskId: "TM-001" }))
  assertEquals(el.innerHTML.includes("active-thread"), false)
  unmount(el)
})

// ── ReloadBanner ──────────────────────────────────────────────────────────────

import { ReloadBanner } from "./components.ts"

Deno.test("ReloadBanner renders nothing when reloadAvail is false", () => {
  const avail = signal(false)
  const el = mount(h(ReloadBanner, { reloadAvail: avail }))
  assertEquals(el.innerHTML.trim(), "")
  unmount(el)
})

Deno.test("ReloadBanner renders when reloadAvail is true", () => {
  const avail = signal(true)
  const el = mount(h(ReloadBanner, { reloadAvail: avail }))
  assertMatch(el.innerHTML, /Reload/)
  assertMatch(el.innerHTML, /Updated/)
  unmount(el)
})

// ── SelectionBubble ───────────────────────────────────────────────────────────

import { SelectionBubble } from "./components.ts"
import type { SelectionState } from "./components.ts"

Deno.test("SelectionBubble renders nothing when selection is null", () => {
  const sel = signal<SelectionState | null>(null)
  const compose = signal<SelectionState | null>(null)
  const el = mount(h(SelectionBubble, { selection: sel, compose }))
  assertEquals(el.innerHTML.trim(), "")
  unmount(el)
})

Deno.test("SelectionBubble renders quote text when selection present", () => {
  const fakeRect = { left: 100, top: 200, right: 200, bottom: 220, width: 100, height: 20 }
  const sel = signal<SelectionState | null>({
    text: "highlighted text here",
    range: { getBoundingClientRect: () => fakeRect } as unknown as Range,
    rect: fakeRect as DOMRect,
    sectionId: "step-1",
  })
  const compose = signal<SelectionState | null>(null)
  const el = mount(h(SelectionBubble, { selection: sel, compose }))
  assertMatch(el.innerHTML, /highlighted text here/)
  assertMatch(el.innerHTML, /Comment/)
  unmount(el)
})

Deno.test("SelectionBubble truncates long text", () => {
  const fakeRect = { left: 0, top: 0, right: 50, bottom: 20, width: 50, height: 20 }
  const longText = "a".repeat(60)
  const sel = signal<SelectionState | null>({
    text: longText,
    range: { getBoundingClientRect: () => fakeRect } as unknown as Range,
    rect: fakeRect as DOMRect,
    sectionId: "step-1",
  })
  const compose = signal<SelectionState | null>(null)
  const el = mount(h(SelectionBubble, { selection: sel, compose }))
  // Should show truncated version with ellipsis, not the full 60 chars
  assertMatch(el.innerHTML, /…/)
  unmount(el)
})

// bin/tm-rich/components.ts — Preact components for the tm review rich layer
// Imported by components.test.ts and inlined into richScript() in tm.ts

import { h, Fragment } from "npm:preact@10"
import { useState, useEffect } from "npm:preact@10/hooks"
import { type Signal } from "npm:@preact/signals@1"

// ── types ─────────────────────────────────────────────────────────────────────

export interface RichMsg {
  role: "user" | "claude"
  ts: string
  text: string
}

export interface RichThread {
  id: string
  status: "open" | "resolved" | "wontfix" | "orphaned"
  section: string
  quote: string
  qHead: string
  msgs: RichMsg[]
}

export interface SelectionState {
  text: string
  range: Range
  rect: DOMRect
  sectionId: string
}

export interface ThreadCardProps {
  t: RichThread
  threads: Signal<RichThread[]>
  activeThread: Signal<string | null>
  tmOrigin: string
  tmToken: string
  taskId: string
}

// ── Msg ───────────────────────────────────────────────────────────────────────

export function Msg({ m }: { m: RichMsg }) {
  return h("div", { class: "thread-msg" },
    h("div", { class: `msg-avatar ${m.role}` }, m.role === "user" ? "U" : "C"),
    h("div", { class: "msg-body" },
      h("div", { class: "msg-meta" }, (m.role === "claude" ? "Claude" : "You") + " · " + m.ts),
      h("div", { class: "msg-text", dangerouslySetInnerHTML: {
        __html: m.text.replace(/</g, "&lt;").replace(/\n/g, "<br>"),
      }}),
    ),
  )
}

// ── ThreadCard ────────────────────────────────────────────────────────────────

export function ThreadCard({ t, threads, activeThread, tmOrigin, tmToken, taskId }: ThreadCardProps) {
  const isResolved = t.status === "resolved" || t.status === "wontfix"
  const [collapsed, setCollapsed] = useState(isResolved)
  const [reply, setReply] = useState("")
  const isActive = activeThread.value === t.id

  async function sendReply() {
    const text = reply.trim()
    if (!text) return
    const ts = new Date().toLocaleString("sv").slice(0, 16)
    const msg: RichMsg = { role: "user", ts, text }
    threads.value = threads.value.map(x =>
      x.id === t.id ? { ...x, msgs: [...x.msgs, msg] } : x
    )
    setReply("")
    if (tmOrigin) {
      try {
        await fetch(`${tmOrigin}/comments?task=${encodeURIComponent(taskId)}`, {
          method: "PATCH",
          headers: { "X-TM-Token": tmToken, "Content-Type": "application/json" },
          body: JSON.stringify({ id: t.id, msg }),
        })
      } catch (_) { /* offline */ }
    }
  }

  return h("div", {
    id: `thread-${t.id}`,
    class: ["thread", collapsed ? "collapsed" : "", isActive ? "active-thread" : ""].filter(Boolean).join(" "),
  },
    h("div", { class: "thread-header", onClick: () => setCollapsed(c => !c) },
      h("span", { class: `thread-status ${t.status}` }, t.status),
      h("span", { class: "thread-anchor" }, `\u201c${(t.quote || "").slice(0, 60)}\u2026\u201d`),
      h("span", { class: "thread-chevron" }, "▾"),
    ),
    !collapsed && h(Fragment, null,
      h("div", { class: "thread-msgs" },
        ...(t.msgs.map((m, i) => h(Msg, { key: `${m.ts}-${i}`, m }))),
      ),
      !isResolved && h("div", { class: "thread-reply" },
        h("input", {
          type: "text",
          placeholder: "Reply\u2026",
          value: reply,
          onInput: (e: Event) => setReply((e.target as HTMLInputElement).value),
          onKeyDown: (e: KeyboardEvent) => {
            if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendReply() }
          },
        }),
        h("button", { class: "btn-reply", onClick: sendReply }, "Reply"),
      ),
    ),
  )
}

// ── SelectionBubble ───────────────────────────────────────────────────────────

export function SelectionBubble({ selection, compose }: {
  selection: Signal<SelectionState | null>
  compose: Signal<SelectionState | null>
}) {
  const sel = selection.value
  if (!sel) return null

  const { rect, text } = sel
  const left = Math.min(rect.left + rect.width / 2 - 80, (globalThis.window?.innerWidth ?? 1024) - 200)

  return h("div", {
    id: "tm-bubble-inner",
    style: {
      position: "fixed", zIndex: 9000,
      left: `${left}px`, top: `${rect.top - 44}px`,
      display: "flex", alignItems: "center", gap: ".3rem",
      background: "var(--surface2)", border: "1px solid var(--accent)",
      borderRadius: "20px", padding: ".25rem .6rem",
      boxShadow: "0 4px 16px rgba(0,0,0,.5)",
    },
  },
    h("span", {
      style: { fontSize: ".72rem", color: "var(--muted)", maxWidth: "180px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
    }, text.length > 40 ? text.slice(0, 40) + "\u2026" : text),
    h("button", {
      style: { background: "var(--accent)", color: "white", border: "none", borderRadius: "12px", padding: ".2rem .55rem", fontSize: ".75rem", fontWeight: 600, cursor: "pointer" },
      onClick: () => { compose.value = sel; selection.value = null },
    }, "+ Comment"),
  )
}

// ── ComposeBox ────────────────────────────────────────────────────────────────

export function ComposeBox({ compose, threads, tmOrigin, tmToken, taskId }: {
  compose: Signal<SelectionState | null>
  threads: Signal<RichThread[]>
  tmOrigin: string
  tmToken: string
  taskId: string
}) {
  const c = compose.value
  const [text, setText] = useState("")

  if (!c) return null

  async function submit() {
    if (!text.trim() || !c) return
    const ts = new Date().toLocaleString("sv").slice(0, 16)
    const tid = `t-${Date.now()}`
    const newThread: RichThread = {
      id: tid, status: "open", section: c.sectionId,
      quote: c.text, qHead: c.text.slice(0, 20),
      msgs: [{ role: "user", ts, text: text.trim() }],
    }
    try {
      const mark = document.createElement("mark")
      mark.className = "thread-highlight"
      mark.dataset.threadId = tid
      c.range.surroundContents(mark)
    } catch (_) { /* cross-node selection */ }
    threads.value = [...threads.value, newThread]
    compose.value = null
    if (tmOrigin) {
      try {
        await fetch(`${tmOrigin}/comments?task=${encodeURIComponent(taskId)}`, {
          method: "POST",
          headers: { "X-TM-Token": tmToken, "Content-Type": "application/json" },
          body: JSON.stringify(newThread),
        })
      } catch (_) { /* offline */ }
    }
  }

  const left = Math.min(c.rect.left, (globalThis.window?.innerWidth ?? 1024) - 376)

  return h("div", {
    id: "tm-compose-inner",
    style: {
      position: "fixed", zIndex: 8999, width: "360px",
      top: `${c.rect.bottom + 8}px`, left: `${left}px`,
      border: "1px solid var(--accent)", borderRadius: "8px",
      overflow: "hidden", background: "var(--surface2)",
      boxShadow: "0 8px 24px rgba(0,0,0,.5)",
    },
  },
    h("div", { style: { padding: ".45rem .75rem", borderBottom: "1px solid var(--border)", fontSize: ".78rem", color: "var(--muted)" } },
      h("strong", { style: { color: "var(--accent)" } }, "\u201c"), " ", c.text.slice(0, 80),
    ),
    h("textarea", {
      style: { width: "100%", background: "transparent", border: "none", padding: ".6rem .75rem", color: "var(--text)", font: "14px/1.5 Inter,sans-serif", resize: "none", outline: "none", minHeight: "60px" },
      placeholder: "Add a comment\u2026",
      autoFocus: true,
      value: text,
      onInput: (e: Event) => setText((e.target as HTMLTextAreaElement).value),
      onKeyDown: (e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submit()
        if (e.key === "Escape") compose.value = null
      },
    }),
    h("div", { style: { display: "flex", gap: ".5rem", padding: ".5rem .75rem", background: "var(--surface)", borderTop: "1px solid var(--border)", justifyContent: "flex-end" } },
      h("button", { class: "btn-sm", onClick: () => { compose.value = null } }, "Cancel"),
      h("button", { class: "btn-sm primary", onClick: submit }, "Comment"),
    ),
  )
}

// ── ReloadBanner ──────────────────────────────────────────────────────────────

export function ReloadBanner({ reloadAvail }: { reloadAvail: Signal<boolean> }) {
  if (!reloadAvail.value) return null
  return h("div", {
    style: {
      position: "fixed", top: 0, left: 0, right: 0, zIndex: 9500,
      display: "flex", alignItems: "center", justifyContent: "center", gap: ".75rem",
      padding: ".45rem 1rem", background: "#1a2340",
      borderBottom: "1px solid var(--accent)", fontSize: ".8rem", color: "var(--text)",
    },
  },
    h("strong", { style: { color: "var(--accent)" } }, "Updated"), " File changed on disk.",
    h("button", {
      onClick: () => globalThis.location?.reload?.(),
      style: { background: "var(--accent)", color: "#fff", border: "none", borderRadius: "6px", padding: ".22rem .65rem", fontSize: ".75rem", fontWeight: 600, cursor: "pointer" },
    }, "Reload"),
    h("button", {
      onClick: () => { reloadAvail.value = false },
      style: { background: "transparent", border: "none", color: "var(--muted)", cursor: "pointer" },
    }, "\u2715"),
  )
}

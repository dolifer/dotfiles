// No build step: Orca strips the types and compiles the JSX when the panel loads.
import { atom, Button, Heading, plugin, Progress, read, Row, set, Stack, Table, Text, type PanelContext } from 'orca'
import type { TmTask } from './protocol'

/** What the worker last reported; null until it answers. */
const report = atom<{ tasks: TmTask[]; error?: string } | null>(null)

async function refresh(): Promise<void> {
  set(report, await plugin.request('tasks.get'))
}

function duration(ms: number | null): string {
  if (ms === null) return '-'
  const min = Math.floor(ms / 60_000)
  if (min < 1) return '<1m'
  if (min < 60) return `${min}m`
  const h = Math.floor(min / 60)
  return h < 24 ? `${h}h ${min % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`
}

/** Runs once before the first render; the timer ends with the panel. */
export function setup(ctx: PanelContext): void {
  const timer = setInterval(() => void refresh(), 30_000)
  ctx.subscriptions.push({ dispose: () => clearInterval(timer) })
  void refresh()
}

function summary(t: TmTask): string {
  const parts = [`${t.done}/${t.total} done`, duration(t.ms)]
  if (t.blocked) parts.push(`${t.blocked} blocked`)
  if (t.failed) parts.push(`${t.failed} failed`)
  if (t.retries) parts.push(`${t.retries} retries`)
  return parts.join(' · ')
}

export default function Panel() {
  const value = read(report)
  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Tasks</Heading>
        <Button variant="ghost" onPress={refresh}>
          Refresh
        </Button>
      </Row>
      {value === null ? <Text muted>Loading…</Text> : null}
      {value?.error ? <Text tone="danger">{value.error}</Text> : null}
      {value && !value.error && !value.tasks.length ? <Text muted>No open tm tasks.</Text> : null}
      {value?.tasks.map((t) => (
        <Stack key={t.task} gap="xs">
          <Text weight="semibold">
            {t.task} · {t.title}
          </Text>
          <Progress label={summary(t)} value={t.total ? Math.round((t.done / t.total) * 100) : 0} />
          <Table
            label={`${t.task} steps`}
            columns={[
              { key: 'step', label: 'Step' },
              { key: 'status', label: 'Status' },
              { key: 'time', label: 'Time' },
              { key: 'retries', label: 'Retries' },
              { key: 'route', label: 'Planned agent' }
            ]}
            rows={t.steps.map((s) => ({
              key: String(s.n),
              cells: { step: `${s.n}. ${s.title}`, status: s.status, time: duration(s.ms), retries: String(s.retries), route: s.route ?? '-' }
            }))}
          />
        </Stack>
      ))}
    </Stack>
  )
}

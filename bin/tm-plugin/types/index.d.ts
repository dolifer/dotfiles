declare module 'claude-code' {
  interface PluginState {
    'tm': {
      activeTaskId:       string
      activeTaskSlug:     string
      activeTaskTitle:    string
      activeStep:         number
      totalSteps:         number
      stepTitle:          string
      taskStatus:         string
      projectRoot:        string
      hereRoot:           string
      contextPct:         number
      contextUse:         { tokens: number | null; window: number | null }
      closedSeen:         { task: string; closed: number }
      governorHeld:       string
      paneOpen:           boolean
      stats:              {
        task: string; title: string; total: number; done: number
        blocked: number; failed: number; retries: number; ms: number | null
        steps: readonly {
          n: number; title: string; ms: number | null; retries: number; route?: string
          status: "pending" | "active" | "done" | "skipped" | "running" | "review" | "blocked" | "failed"
        }[]
      } | null
      config:             {
        adhdMode:           "on" | "off"
        workRules:          "on" | "off"
        governor:           "on" | "off"
        softAt:             number
        hardAt:             number
        softTokens:         number
        hardTokens:         number
        autoAdvance:        boolean
        stopOnStepComplete: boolean
        stepModel:          "haiku" | "sonnet" | "opus"
        auditMode:          "silent" | "badge" | "full"
        ghIssues:           boolean
        autonomy:           "guided" | "auto-step" | "auto-task"
        maxParallel:        number
        reviewAgent:        "claude" | "codex"
        prNoToolNames:      boolean
        commitSteps:        boolean
        providers:          string[]
        routing:            Record<string, { agent: string; model: string; effort?: string }>
      }
    }
  }
}

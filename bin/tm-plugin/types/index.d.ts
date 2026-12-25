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
      healthBlocked:      boolean
      healthDeferredOnce: boolean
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
        adhdMode:           string
        warnAt:             number
        proposeAt:          number
        blockAt:            number
        autoAdvance:        boolean
        stopOnStepComplete: boolean
        stepModel:          string
        auditMode:          string
        ghIssues:           boolean
        autonomy:           "guided" | "auto-step" | "auto-task"
        maxParallel:        number
        reviewAgent:        "claude" | "codex"
        prNoToolNames:      boolean
        commitSteps:        boolean
      }
    }
  }
}

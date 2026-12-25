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

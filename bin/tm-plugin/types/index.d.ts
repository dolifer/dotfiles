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
      contextPct:         number
      healthBlocked:      boolean
      healthDeferredOnce: boolean
      auditReReads:       number
      auditRedundantCmds: number
      auditPollingCalls:  number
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
      }
    }
  }
}

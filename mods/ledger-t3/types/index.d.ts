declare module 'claude-code' {
  interface PluginState {
    /**
     * `threadTitle`: the title the mod last gave, or tried to give, the T3 Code thread of session `sessionId`, and whether
     * the rename went through. `queued`: the slug of the `go <slug>` the model queued in a fresh run of this thread for the
     * ledger mod's current arm, which the turn end marks continued elsewhere.
     */
    'ledger-t3': {
      threadTitle: { sessionId: string; title: string; renamed: boolean } | null
      queued: string | null
    }
  }
}

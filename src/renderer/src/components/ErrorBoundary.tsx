/**
 * Root error boundary. Without one, any error thrown while rendering unmounts
 * the whole React tree and leaves a blank window that only a restart fixes.
 * This catches it, shows what happened, and offers a reload — transcripts and
 * settings live in the main process and SQLite, so reloading loses nothing.
 */
import React from 'react'

interface State {
  error: Error | null
}

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    console.error('[renderer] render error', error, info.componentStack)
  }

  render(): React.ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    // Plain elements only: the shared UI primitives may be what failed.
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-background p-8 text-foreground">
        <div className="max-w-xl space-y-3">
          <div className="text-sm font-medium">Something went wrong displaying the app</div>
          <div className="text-xs text-muted-foreground">
            Your chats and settings are safe — they are stored outside this window. Reload to carry
            on. If this keeps happening, please report it with the message below.
          </div>
          <pre className="selectable max-h-48 overflow-auto whitespace-pre-wrap rounded border border-border bg-muted p-2 text-[11px]">
            {error.message || String(error)}
          </pre>
          <div className="flex gap-2">
            <button
              autoFocus
              aria-label="Reload the app window"
              onClick={() => window.location.reload()}
              className="cursor-pointer rounded-md bg-primary px-3 py-1.5 text-xs font-medium text-primary-foreground"
            >
              Reload
            </button>
            <button
              aria-label="Dismiss this error and try to continue"
              onClick={() => this.setState({ error: null })}
              className="cursor-pointer rounded-md border border-border px-3 py-1.5 text-xs"
            >
              Try to continue
            </button>
          </div>
        </div>
      </div>
    )
  }
}

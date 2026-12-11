/**
 * Renderer entry: mounts the app inside its providers (tRPC, React Query,
 * tooltips, confirm dialog) behind a root error boundary.
 */
import React, { useState } from 'react'
import ReactDOM from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createTrpcClient, trpc } from './lib/trpc'
import { ConfirmProvider } from './components/ConfirmDialog'
import { ErrorBoundary } from './components/ErrorBoundary'
import { TooltipProvider } from './components/ui/tooltip'
import App from './App'
import './styles/globals.css'

function Root(): React.JSX.Element {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } }
      })
  )
  const [trpcClient] = useState(() => createTrpcClient())

  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        {/* TooltipProvider must wrap ConfirmProvider: the confirm dialog it
            renders contains Tip tooltips, and a tooltip outside the provider
            throws — which used to blank the whole window on any confirm. */}
        <ErrorBoundary>
          <TooltipProvider delayDuration={400} skipDelayDuration={300}>
            <ConfirmProvider>
              <App />
            </ConfirmProvider>
          </TooltipProvider>
        </ErrorBoundary>
      </QueryClientProvider>
    </trpc.Provider>
  )
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
)

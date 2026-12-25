import { installMock } from './devMock'

await installMock()

// ?splash=1 runs in the frameless boot window: render the splash ONLY and
// keep the whole app (three.js, demo graph, model preload) out of it.
if (location.hash.includes('splash')) {
  await import('./splash')
} else {
  const [{ default: App }, React] = await Promise.all([import('./App'), import('react'), import('./styles/index.css')])
  const { createRoot } = await import('react-dom/client')

  // A render error anywhere in the app used to unmount the whole tree,
  // leaving the blank dark window users reported. The boundary keeps the
  // window alive, shows the actual error + stack, and offers a clean way
  // back into a fresh render (ErrorBoundary can only recover remounting).
  class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
    state = { error: null as Error | null }

    static getDerivedStateFromError(error: Error) {
      return { error }
    }

    componentDidCatch(error: Error, info: { componentStack?: string }) {
      console.error('[App] render crash:', error, info.componentStack)
    }

    render() {
      if (this.state.error) {
        return (
          <div style={{ margin: '2rem auto', maxWidth: 780, font: '13px/1.6 ui-monospace, monospace', color: '#e5484d', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            <h2 style={{ fontSize: 16, marginBottom: '0.75rem' }}>UI crash</h2>
            <div style={{ marginBottom: '0.75rem' }}>{this.state.error.message}</div>
            <pre style={{ color: '#9aa4b2', fontSize: 12 }}>{this.state.error.stack}</pre>
            <button
              type="button"
              onClick={() => this.setState({ error: null })}
              style={{ marginTop: '1rem', padding: '6px 14px', cursor: 'pointer' }}
            >Reload</button>
          </div>
        )
      }
      return this.props.children
    }
  }

  createRoot(document.getElementById('root')!).render(<React.StrictMode><ErrorBoundary><App /></ErrorBoundary></React.StrictMode>)
}

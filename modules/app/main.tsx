import { installMock } from './devMock'

await installMock()

// ?splash=1 runs in the frameless boot window: render the splash ONLY and
// keep the whole app (three.js, demo graph, model preload) out of it.
if (location.hash.includes('splash')) {
  await import('./splash')
} else {
  const [{ default: App }, React] = await Promise.all([import('./App'), import('react'), import('./style.css')])
  const { createRoot } = await import('react-dom/client')
  createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)
}

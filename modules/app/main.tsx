import React from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import './style.css'
import { installMock } from './devMock'

await installMock()

createRoot(document.getElementById('root')!).render(<React.StrictMode><App /></React.StrictMode>)

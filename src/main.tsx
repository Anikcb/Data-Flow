import { createRoot } from 'react-dom/client'
import '@fontsource/ibm-plex-sans/latin-400.css'
import '@fontsource/ibm-plex-sans/latin-500.css'
import '@fontsource/ibm-plex-sans/latin-600.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-600.css'
import './styles.css'
import { App } from './ui/App'
import { refresh } from './ui/store'

// Find out who is signed in first, so nobody sees another person's drafts flash by.
await refresh()
createRoot(document.getElementById('root')!).render(<App />)

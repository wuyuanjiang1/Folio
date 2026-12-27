import { createRoot } from 'react-dom/client'
import App from './App'
import './styles.css'
import './shared/stylekit.css'
import './shared/harbor.css'
import './desktop.css'
import './shared/send.css'
import './shared/quick.css'
import './shared/clipboard.css'

import { initAppearance } from './appearance'
initAppearance()
createRoot(document.getElementById('root')!).render(<App />)

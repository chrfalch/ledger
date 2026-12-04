import '@xyflow/react/dist/style.css';
import './styles.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { TaskPage } from './taskapp.tsx';

const syncAppHeight = () => {
  const viewport = window.visualViewport;
  // The visual viewport leaves out mobile browser bars. Scaling it back undoes a pinch zoom,
  // which would otherwise shrink the whole app to the zoomed-in area.
  const height = viewport ? viewport.height * viewport.scale : window.innerHeight;
  document.documentElement.style.setProperty('--app-height', `${height}px`);
};
syncAppHeight();
window.addEventListener('resize', syncAppHeight);
window.addEventListener('orientationchange', syncAppHeight);
window.visualViewport?.addEventListener('resize', syncAppHeight);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <TaskPage />
  </StrictMode>,
);

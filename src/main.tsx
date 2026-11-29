import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App.tsx';
import { ExtensionAuthBridge } from './components/ExtensionAuthBridge.tsx';

const isExtensionAuthBridge =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('extensionAuth') === '1';

createRoot(document.getElementById('root')!).render(
  <StrictMode>{isExtensionAuthBridge ? <ExtensionAuthBridge /> : <App />}</StrictMode>,
);

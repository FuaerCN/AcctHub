import { QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { queryClient } from './app/query-client';
import './index.css';

// OIDC 服务端只向本站根路径返回状态，票据保留在 HttpOnly Cookie 中。
if (!__ACCTHUB_SANDBOX__ && location.pathname === '/' && new URLSearchParams(location.search).has('oidc')) {
  history.replaceState(history.state, '', `/oauth/callback${location.search}`);
}
const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root mount element #root not found');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <QueryClientProvider client={queryClient}>
      <App />
    </QueryClientProvider>
  </React.StrictMode>
);

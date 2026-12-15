// SPDX-License-Identifier: Apache-2.0
import '@faibotic/ui-tokens';
import './styles/app.css';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/App.tsx';
import { applyTheme, readTheme } from './app/theme.ts';

applyTheme(readTheme());

const root = document.getElementById('root');
if (root === null) throw new Error('Thiếu phần tử #root');
createRoot(root).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

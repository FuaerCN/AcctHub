import { defineConfig } from 'vite';
import base from '../vite.config';
export default defineConfig(({ mode }) => ({
  ...base,
  plugins: [
    base.plugins,
    {
      name: 'preview-entry',
      transformIndexHtml: {
        order: 'pre',
        handler(html) {
          return mode === 'sandbox'
            ? html.replace(
                '<script type="module"',
                '<script type="module" src="../../../scripts/worker/classic.ts"></script><script type="module"'
              )
            : html;
        },
      },
    },
  ],
  define: { __ACCTHUB_SANDBOX__: JSON.stringify(mode === 'sandbox') },
}));

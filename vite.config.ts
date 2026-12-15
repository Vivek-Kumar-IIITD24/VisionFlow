import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const ORT_WASM_FILES = [
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
];

/**
 * Serves ONNX Runtime Web WASM/JSEP runtime files locally under /ort-wasm/
 * during development and copies them into dist/ort-wasm/ during production
 * builds so browser inference never depends on external JS/WASM CDNs.
 */
function onnxRuntimeWasmPlugin(): Plugin {
  const ortDistDir = path.resolve(
    process.cwd(),
    'node_modules/onnxruntime-web/dist',
  );

  return {
    name: 'visionflow-ort-wasm',
    configureServer(server) {
      server.middlewares.use('/ort-wasm', (req, res, next) => {
        const cleanName = (req.url || '').split('?')[0].replace(/^\/+/, '');
        if (!cleanName || cleanName.includes('..') || cleanName.includes('/')) {
          next();
          return;
        }
        const filePath = path.join(ortDistDir, cleanName);
        if (!fs.existsSync(filePath)) {
          next();
          return;
        }
        if (cleanName.endsWith('.wasm')) {
          res.setHeader('Content-Type', 'application/wasm');
        } else if (cleanName.endsWith('.mjs') || cleanName.endsWith('.js')) {
          res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
        }
        res.setHeader('Cache-Control', 'public, max-age=86400');
        fs.createReadStream(filePath).pipe(res);
      });
    },
    writeBundle(options) {
      const outDir = options.dir || path.resolve(process.cwd(), 'dist');
      const targetDir = path.join(outDir, 'ort-wasm');
      fs.mkdirSync(targetDir, { recursive: true });
      for (const file of ORT_WASM_FILES) {
        const src = path.join(ortDistDir, file);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(targetDir, file));
        }
      }
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwindcss(), onnxRuntimeWasmPlugin()],
  optimizeDeps: {
    exclude: ['onnxruntime-web'],
  },
  server: {
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
    hmr: false,
  },
  preview: {
    host: '0.0.0.0',
    port: 3000,
  },
});

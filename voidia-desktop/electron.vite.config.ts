import { resolve } from 'node:path'
import { cpSync } from 'node:fs'
import { defineConfig } from 'electron-vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

const pdfRoot = resolve(__dirname,'node_modules/pdfjs-dist')

// electron-vite 默认约定：src/main/index.ts → out/main/index.js
//                          src/preload/index.ts → out/preload/index.js
//                          src/renderer/index.html → out/renderer/index.html
export default defineConfig({
  main: {
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
      },
    },
  },
  preload: {
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/preload/index.ts'),quick:resolve(__dirname,'src/preload/quick.ts') },
      },
    },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react(), tailwindcss(), {
      // PDF.js looks up character maps and standard fonts by their original filenames.
      name:'pdf-local-resources',
      config(_,env) {
        const root = env.command==='build' ? './pdfjs/' : '/@fs/'+pdfRoot.replaceAll('\\','/')+'/'
        return {define:{'import.meta.env.PDF_ASSETS': JSON.stringify(root)}}
      },
      writeBundle(options) {
        for (const pkg of ['ooxml','ooxml-legacy-office']) {
          for (const file of ['LICENSE','THIRD_PARTY_NOTICES.md']) {
            cpSync(resolve(__dirname,'node_modules/@silurus',pkg,file),resolve(options.dir,'licenses',pkg,file))
          }
        }
        for (const name of ['cmaps','standard_fonts','LICENSE']) {
          cpSync(resolve(pdfRoot,name),resolve(options.dir,'pdfjs',name),{recursive:true})
        }
      },
    }],
    build: {
      rollupOptions: {
        input: { index:resolve(__dirname,'src/renderer/index.html'),quick:resolve(__dirname,'src/renderer/quick.html') },
      },
    },
  },
})

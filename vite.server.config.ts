import { defineConfig } from 'vite'

export default defineConfig({
  publicDir: false,
  build: {
    ssr: true, outDir: 'dist-server', target: 'node22', emptyOutDir: true,
    rollupOptions: {
      input: { index: 'server/index.ts', grader: 'server/grader.ts', user: 'server/user.ts', grade: 'server/grade.ts' },
      output: { entryFileNames: '[name].js', chunkFileNames: '[name]-[hash].js' },
    },
  },
})

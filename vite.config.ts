import { defineConfig } from 'vite'
import logseqPlugin from 'vite-plugin-logseq'

// CJS package exporting `exports.default`: native ESM import yields the whole exports object.
const logseqDevPlugin = (logseqPlugin as any).default ?? logseqPlugin

export default defineConfig(({ mode }) => {
  const plugins = []
  if (mode === 'development') {
    plugins.push(logseqDevPlugin())
  }
  return {
    base: './',
    plugins,
    build: {
      target: 'esnext',
    },
  }
})

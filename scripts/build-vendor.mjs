#!/usr/bin/env node
/**
 * 将 Cytoscape.js + cytoscape-dagre + cytoscape-fcose 打包为单个自包含浏览器 ESM，
 * 落盘至 src/vendor/workbench-graph-libs.mjs，确保插件运行时保持零 npm runtime 依赖。
 */
import { mkdirSync, statSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import * as esbuild from 'esbuild'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outFile = resolve(root, 'src/vendor/workbench-graph-libs.mjs')
mkdirSync(dirname(outFile), { recursive: true })

const entryCode = `
import cytoscape from 'cytoscape'
import dagre from 'cytoscape-dagre'
import fcose from 'cytoscape-fcose'

let registered = false
export function ensureGraphLayouts() {
  if (registered) return cytoscape
  try { cytoscape.use(dagre) } catch {}
  try { cytoscape.use(fcose) } catch {}
  registered = true
  return cytoscape
}

export function createCytoscape(options) {
  const cyLib = ensureGraphLayouts()
  return cyLib(options)
}

export { cytoscape }
export default createCytoscape
`

await esbuild.build({
  stdin: {
    contents: entryCode,
    resolveDir: root,
    loader: 'js',
    sourcefile: 'workbench-graph-libs-entry.js',
  },
  outfile: outFile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: ['es2022'],
  minify: true,
  legalComments: 'none',
  define: {
    'process.env.NODE_ENV': '"production"',
    global: 'globalThis',
  },
})

const bytes = statSync(outFile).size
console.log(`[build-vendor] built ${outFile} (${(bytes / 1024).toFixed(1)} KB)`)

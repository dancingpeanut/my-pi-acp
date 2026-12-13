import { rmSync } from 'node:fs'
import { defineConfig } from 'tsup'

export default defineConfig(() => {
  rmSync(new URL('./dist', import.meta.url), { recursive: true, force: true })

  return [
    {
      entry: ['src/index.ts'],
      format: ['esm'],
      platform: 'node',
      target: 'node22',
      sourcemap: true,
      clean: false,
      dts: false,
      splitting: false,
      minify: false,
      banner: {
        js: '#!/usr/bin/env node'
      }
    },
    {
      entry: {
        'pi-extensions/acp-plan-mode': 'src/pi-extensions/acp-plan-mode.ts',
        'pi-extensions/subagent': 'src/pi-extensions/subagent.ts'
      },
      format: ['esm'],
      platform: 'node',
      target: 'node22',
      sourcemap: true,
      clean: false,
      dts: false,
      splitting: false,
      minify: false
    }
  ]
})

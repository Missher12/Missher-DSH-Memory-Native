import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script } from 'node:vm'
import { PANEL_RESULT_TYPES } from '../host/panel-methods.js'

const output = new URL('../client.js', import.meta.url)
const parts = [
  '00-module-shell.js', '10-dictionaries.js', '20-style-transport.js', '30-shared-ui.js',
  '40-activity-reports.js', '42-memory-insights.js', '50-settings.js', '60-knowledge-library.js',
  '70-capture-health.js', '80-memory-panel.js', '90-plugin-entry.js',
]

export function assembleClient() {
  const source = parts.map(part =>
    readFileSync(new URL('../client-src/' + part, import.meta.url), 'utf8').replace(/\r\n/g, '\n'))
  source.splice(1, 0, '    const RESULT_TYPES = ' + JSON.stringify(PANEL_RESULT_TYPES) + '\n')
  const client = source.join('')
  new Script(client, { filename: 'client.js' })
  return client
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const client = assembleClient()
  if (process.argv.includes('--stdout')) {
    process.stdout.write(client)
  } else if (process.argv.includes('--check')) {
    if (existsSync(output) && readFileSync(output, 'utf8').replace(/\r\n/g, '\n') !== client) {
      throw new Error('client.js is stale. Run node scripts/build-client.mjs')
    }
    console.log('Validated client assembly from ' + parts.length + ' source parts')
  } else {
    writeFileSync(output, client)
    console.log('Built client.js')
  }
}

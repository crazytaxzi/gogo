// Only the generated self-test state may receive a synthetic observation.
import { resolve, join } from 'node:path'
import { Incidents } from '../src/incidents.mjs'
const [dir] = process.argv.slice(2)
if (!/^[0-9a-f]{32}$/.test(dir)) throw Error('Invalid test folder')
const db = new Incidents(join(resolve('refuse','wpf',dir),'state','incidents.sqlite'),'Atlas-7')
try {
  if (db.current().revision !== 0) throw Error('Must use fresh state')
  db.observe({ service: true, internet: false, peer: true })
} finally { db.close() }

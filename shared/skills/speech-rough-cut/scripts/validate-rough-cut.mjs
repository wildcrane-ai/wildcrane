import { cli, loadPlan } from './rough-cut.mjs'

await cli('node scripts/validate-rough-cut.mjs --plan <rough-cut.json> --transcript <akb.json>',
  ['plan', 'transcript'], {}, async options => {
    await loadPlan(options.plan, options.transcript)
  })

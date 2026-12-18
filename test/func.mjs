import * as m from 'file:///D:/ASUS/DSH/dsh-comate/lib/index.mjs'

const t0 = Date.now()
const step = (s) => console.log(`\n[${String(Date.now() - t0).padStart(6)}ms] ===== ${s} =====`)

step('1. 额度')
try {
  const c = await m.readCredits()
  console.log(JSON.stringify(c, null, 2))
} catch (e) {
  console.log('FAIL', e.message)
}

step('2. 生图（无 attachments 时降级）')
let imgUrl = null
try {
  const r = await m.generateImage({ prompt: 'a minimal flat-design icon of a paper plane, soft blue gradient background' })
  imgUrl = r.url
  console.log('url:', r.url.slice(0, 90) + '...')
  console.log('credits:', r.credits)
} catch (e) {
  console.log('FAIL', e.message)
}

step('3. 生视频 wait=true（480p / 5s）')
try {
  const v = await m.createVideo({ prompt: 'a paper plane gliding over a calm blue lake, slow camera pan', size: '480p', seconds: '5' })
  console.log('created:', v.id)
  const done = await m.waitVideo(v.id, { maxWaitMs: 240_000, intervalMs: 8000 })
  console.log('status:', done.status, '| progress:', done.progress)
  console.log('url:', done.url ? done.url.slice(0, 90) + '...' : '(无)')
  console.log('credits:', done.credits, '| size:', done.size, '| seconds:', done.seconds)
} catch (e) {
  console.log('FAIL', e.message)
}

console.log('\n总耗时', Date.now() - t0, 'ms')

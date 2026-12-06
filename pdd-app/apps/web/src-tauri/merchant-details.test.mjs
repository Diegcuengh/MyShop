import test from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright'
import { fillDetails, saveDraft, inspectSkus } from './merchant-details.mjs'

test('validates multi-dimensional SKU combinations independent of key order', () => {
  const plan = inspectSkus([
    { specs: [{ key: '款式', value: '红字' }, { key: '尺寸', value: '30cm' }], supplierPriceYuan: 34, supplierQuantity: 10 },
    { specs: [{ key: '尺寸', value: '30cm' }, { key: '款式', value: '红字' }], supplierPriceYuan: null, supplierQuantity: 0 },
    { specs: [{ key: '款式', value: '' }], supplierPriceYuan: 20 },
  ])
  assert.deepEqual(plan.dimensions, [{ name: '款式', values: ['红字'] }, { name: '尺寸', values: ['30cm'] }])
  assert.equal(plan.issues.length, 4)
  assert.ok(plan.issues.some(issue => issue.includes('库存为零')))
})

test('confirms draft only after a successful server response', async () => {
  let clicked = 0
  const page = {
    getByRole: () => ({ waitFor: async () => {}, click: async () => { clicked++ } }),
    waitForResponse: async predicate => {
      const response = { url: () => 'https://mms.pinduoduo.com/glide/mms/goodsCommit/action/edit', request: () => ({ method: () => 'POST' }), ok: () => true, json: async () => ({ success: true }) }
      assert.equal(predicate(response), true)
      return response
    },
  }
  await saveDraft(page)
  assert.equal(clicked, 1)
  page.waitForResponse = async () => ({ ok: () => true, json: async () => ({ success: false, error_msg: '缺少规格' }) })
  await assert.rejects(saveDraft(page), /缺少规格/)
})

test('never reports draft saved when confirmation is missing or invalid', async () => {
  let clicks = 0
  const page = {
    getByRole: (_role, options) => {
      assert.equal(options.name, '保存草稿')
      return { waitFor: async () => {}, click: async () => { clicks++ } }
    },
    waitForResponse: async () => { throw new Error('timeout') },
  }
  await assert.rejects(saveDraft(page), /未收到草稿保存确认/)
  page.waitForResponse = async () => ({ ok: () => false, status: () => 503 })
  await assert.rejects(saveDraft(page), /HTTP 503/)
  page.waitForResponse = async () => ({ ok: () => true, json: async () => { throw new Error('bad JSON') } })
  await assert.rejects(saveDraft(page), /无法识别/)
  assert.equal(clicks, 3)
})

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64')

test('fills clearly labelled properties and checks detail upload', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    await page.setContent(`<label>材质<input></label><label for="brand">品牌</label><select id="brand"><option>其他</option><option>示例品牌</option></select><div>已上传0/50张<input type="file" multiple></div><table><tr><td>红字款</td><td>30cm</td><td><input type="file"></td></tr><tr><td>红字款</td><td>40cm</td><td><input type="file"></td></tr></table><script>document.querySelector('[type=file]').onchange = e => e.target.parentElement.firstChild.textContent = '已上传' + e.target.files.length + '/50张'</script>`)
    const result = await fillDetails(page, {
      apiOrigin: 'http://localhost:3001',
      detailImageUrls: ['http://localhost:3001/api/assets/image?path=detail.png'],
      skuImages: [{ skuId: '1', specs: [{ value: '红字款' }, { value: '30cm' }], imageUrl: 'http://localhost:3001/api/assets/image?path=sku.png' }, { skuId: '2', specs: [{ value: '红字款' }], imageUrl: 'http://localhost:3001/api/assets/image?path=sku2.png' }],
      properties: [{ name: '材质', values: ['石材'] }, { name: '品牌', values: ['示例品牌'] }, { name: '不存在', values: ['未知'] }],
    }, () => {}, async () => new Response(png, { headers: { 'content-type': 'image/png' } }))
    assert.deepEqual(result.filled, ['材质', '品牌'])
    assert.deepEqual(result.manual, ['不存在'])
    assert.equal(result.uploaded, 1)
    assert.deepEqual(result.skuSelected, ['红字款 / 30cm'])
    assert.deepEqual(result.skuManual, ['红字款'])
    assert.equal(await page.getByLabel('材质').inputValue(), '石材')
  } finally { await browser.close() }
})

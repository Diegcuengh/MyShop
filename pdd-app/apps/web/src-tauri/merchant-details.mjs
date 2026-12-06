import { imageSize } from 'image-size'

export function inspectSkus(skus = []) {
  const dimensions = new Map()
  const seen = new Set()
  const issues = []
  for (const [index, sku] of skus.entries()) {
    const pairs = (sku.specs ?? []).map(({ key, value }) => [String(key ?? '').trim(), String(value ?? '').trim()])
    if (!pairs.length || pairs.some(([key, value]) => !key || !value) || new Set(pairs.map(([key]) => key)).size !== pairs.length) {
      issues.push(`第${index + 1}个规格名称或选项无效`)
      continue
    }
    const signature = JSON.stringify([...pairs].sort(([a], [b]) => a.localeCompare(b)))
    if (seen.has(signature)) issues.push(`第${index + 1}个规格组合重复`)
    seen.add(signature)
    for (const [key, value] of pairs) {
      if (!dimensions.has(key)) dimensions.set(key, new Set())
      dimensions.get(key).add(value)
    }
    if (typeof sku.supplierPriceYuan !== 'number' || !Number.isFinite(sku.supplierPriceYuan) || sku.supplierPriceYuan <= 0) issues.push(`第${index + 1}个规格缺少有效供应价`)
    if (sku.supplierQuantity == null) issues.push(`第${index + 1}个规格供应库存未知`)
    else if (!Number.isInteger(sku.supplierQuantity) || sku.supplierQuantity < 0) issues.push(`第${index + 1}个规格供应库存无效`)
    else if (sku.supplierQuantity === 0) issues.push(`第${index + 1}个规格供应库存为零`)
  }
  return { dimensions: [...dimensions].map(([name, values]) => ({ name, values: [...values] })), issues }
}

export async function saveDraft(page) {
  const button = page.getByRole('button', { name: '保存草稿', exact: true })
  await button.waitFor({ state: 'visible', timeout: 15000 })
  const responsePromise = page.waitForResponse(response => {
    const url = new URL(response.url())
    return url.hostname === 'mms.pinduoduo.com' && url.pathname === '/glide/mms/goodsCommit/action/edit' && response.request().method() === 'POST'
  }, { timeout: 20000 }).then(response => ({ response }), error => ({ error }))
  await button.click({ timeout: 10000 })
  const outcome = await responsePromise
  if (outcome.error) throw new Error('未收到草稿保存确认，请检查页面中的必填项或验证提示；不要重复创建商品。')
  if (!outcome.response.ok()) throw new Error(`草稿保存请求失败：HTTP ${outcome.response.status()}`)
  let data
  try { data = await outcome.response.json() } catch { throw new Error('草稿保存返回内容无法识别，请到商家草稿箱核实。') }
  if (data?.success !== true) throw new Error(`草稿未确认保存：${String(data?.error_msg ?? data?.errorMsg ?? data?.message ?? '请检查商家页面').slice(0, 200)}`)
}

async function readDetailImage(source, apiOrigin, fetchImage, index) {
  const url = new URL(source)
  if (url.origin !== new URL(apiOrigin).origin || url.pathname !== '/api/assets/image') throw new Error('不是本地商品图片')
  const response = await fetchImage(url, { redirect: 'error', signal: AbortSignal.timeout(15000) })
  if (!response.ok) throw new Error('无法读取图片')
  const mime = response.headers.get('content-type')?.split(';')[0]
  if (!['image/jpeg', 'image/png'].includes(mime)) throw new Error('仅支持 JPEG 或 PNG')
  const limit = 3 * 1024 * 1024
  if (Number(response.headers.get('content-length')) > limit) throw new Error('图片过大')
  const parts = []
  let size = 0
  for await (const chunk of response.body || []) {
    size += chunk.length
    if (size > limit) throw new Error('图片过大')
    parts.push(chunk)
  }
  const buffer = Buffer.concat(parts)
  const dimensions = imageSize(buffer)
  if ((mime === 'image/jpeg' && dimensions.type !== 'jpg') || (mime === 'image/png' && dimensions.type !== 'png')) throw new Error('图片格式不一致')
  return { name: `detail-${index + 1}.${mime === 'image/png' ? 'png' : 'jpg'}`, mimeType: mime, buffer }
}

export async function fillDetails(page, product, onStatus = () => {}, fetchImage = fetch) {
  const result = { filled: [], manual: [], uploaded: 0, skipped: [], errors: [], skuSelected: [], skuManual: [] }
  for (const property of product.properties ?? []) {
    const name = String(property.name ?? '').trim()
    const values = Array.isArray(property.values) ? property.values.map(value => String(value).trim()).filter(Boolean) : []
    if (!name || values.length !== 1) { if (name) result.manual.push(name); continue }
    try {
      const input = page.getByLabel(name, { exact: true })
      if (await input.count() !== 1 || !await input.isVisible()) { result.manual.push(name); continue }
      const kind = await input.evaluate(element => ({ tag: element.tagName, type: element.getAttribute('type'), readonly: element.hasAttribute('readonly') }))
      if (kind.tag === 'SELECT') await input.selectOption({ label: values[0] })
      else if ((kind.tag === 'INPUT' && (!kind.type || kind.type === 'text') || kind.tag === 'TEXTAREA') && !kind.readonly) await input.fill(values[0])
      else { result.manual.push(name); continue }
      const actual = kind.tag === 'SELECT' ? await input.evaluate(element => element.selectedOptions[0]?.textContent?.trim()) : await input.inputValue()
      if (actual === values[0]) result.filled.push(name)
      else result.manual.push(name)
    } catch { result.manual.push(name) }
  }
  const sources = [...new Set(product.detailImageUrls ?? [])].slice(0, 50)
  const files = []
  for (const [index, source] of sources.entries()) {
    onStatus(`正在读取详情图 ${index + 1}/${sources.length}。`)
    try { files.push(await readDetailImage(source, product.apiOrigin, fetchImage, index)) }
    catch { result.skipped.push(index + 1) }
  }
  if (files.length) {
    onStatus(`正在上传 ${files.length} 张详情图。`)
    try {
      const index = await page.evaluate(() => [...document.querySelectorAll('input[type="file"]')].findIndex(el => (el.closest('div')?.innerText ?? '').includes('/50张')))
      if (index < 0) throw new Error('未找到详情图上传控件')
      await page.locator('input[type="file"]').nth(index).setInputFiles(files)
      await page.getByText(new RegExp(`已上传\\s*${files.length}\\s*/\\s*50\\s*张`)).first().waitFor({ state: 'visible', timeout: 60000 })
      result.uploaded = files.length
    } catch (error) {
      result.errors.push(`详情图上传未确认：${error instanceof Error ? error.message : String(error)}`)
    }
  }
  for (const sku of product.skuImages ?? []) {
    const values = (sku.specs ?? []).map(spec => String(spec.value ?? '').trim()).filter(Boolean)
    const name = values.join(' / ') || sku.skuId || '未命名规格'
    try {
      if (!values.length) throw new Error('缺少规格')
      let rows = page.locator('tr')
      for (const value of values) rows = rows.filter({ has: page.getByText(value, { exact: true }) })
      if (await rows.count() !== 1) throw new Error('规格位置不唯一')
      const row = rows.first()
      const input = row.locator('input[type="file"]')
      if (await input.count() !== 1) throw new Error('未找到对应规格图片控件')
      const image = await readDetailImage(sku.imageUrl, product.apiOrigin, fetchImage, 0)
      await input.setInputFiles(image)
      result.skuSelected.push(name)
    } catch { result.skuManual.push(name) }
  }
  return result
}

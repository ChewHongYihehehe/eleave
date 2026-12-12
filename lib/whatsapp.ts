import { supabaseAdmin } from './supabaseAdmin'

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp 通知(官方 WhatsApp Cloud API,只给服务器端用)。
//
// 网站直接呼叫 Meta 的 API 发消息,不需要另外开着任何电脑。
// 主动发出的通知(新申请、审批结果、每日提醒)必须用「已经过 Meta 审核的模板」,
// 模板名称和内容见 README 的「WhatsApp 通知」一节。
//
// 和 Telegram 一样:通知是附加功能,这里的函数都不会 throw,
// 失败只 console.error,不影响申请、审批本身。没设定环境变量时整个模块什么都不做。
// ─────────────────────────────────────────────────────────────────────────────

const TOKEN = process.env.WHATSAPP_TOKEN
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID
const API_VERSION = process.env.WHATSAPP_API_VERSION || 'v23.0'
const TEMPLATE_LANG = process.env.WHATSAPP_TEMPLATE_LANG || 'en'
const SEND_TIMEOUT_MS = 6000

export const whatsappEnabled = () => !!(TOKEN && PHONE_NUMBER_ID)

/** 模板名称(要和在 WhatsApp Manager 里建的模板一模一样) */
export const WA_TEMPLATES = {
  newRequest: 'leave_new_request_v2',
  /** 新版批准通知:姓名 / 假别 / 日期 / 原因 / 余额 各一行。审核还没过时自动退回 v2(见 fallback) */
  newRequestV3: 'leave_new_request_v3',
  cancelRequest: 'leave_cancel_request_v2',
  update: 'leave_update_v2',
  reminder: 'leave_reminder_v2',
} as const
export type WaTemplateName = (typeof WA_TEMPLATES)[keyof typeof WA_TEMPLATES]

/** 给 notifyManagers 用:要发哪个模板、填什么、按钮按下后回传什么 */
export type WaManagerNotice = {
  template: WaTemplateName
  params: string[]
  /** 快速回复按钮的回传值,顺序要和模板里按钮的顺序一样,例如 ['a:<id>', 'r:<id>'] */
  buttonPayloads?: string[]
  /** 主模板发送失败(例如新模板还没审核通过)时改发这个 */
  fallback?: { template: WaTemplateName; params: string[] }
}

/**
 * 把号码整理成 WhatsApp 用的格式:只留数字,国家码开头,例如 60123456789。
 * 马来西亚号码写成 012-345 6789 / 0123456789 也接受,会自动补 60。
 * 不像手机号码就回 null。
 */
export function normalizeWhatsAppPhone(input: unknown): string | null {
  let d = String(input ?? '').replace(/\D/g, '')
  if (!d) return null
  if (d.startsWith('0')) d = `60${d.slice(1)}` // 012… → 6012…
  if (d.length < 10 || d.length > 15) return null
  return d
}

/** Telegram 用的 HTML 文字 → WhatsApp 纯文字(<b>粗体</b> → *粗体*,其他标签去掉,还原 &amp; 等) */
export function htmlToWhatsApp(html: string): string {
  return html
    .replace(/<\/?b>/g, '*')
    .replace(/<\/?i>/g, '_')
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .trim()
}

/**
 * 模板变量的限制:不能有换行、Tab、连续 4 个以上空格,也不能是空的。
 * 这里统一整理,太长就截断。
 */
export function waParam(text: unknown, max = 500): string {
  const s = String(text ?? '')
    .replace(/[\r\n\t]+/g, ' · ')
    .replace(/ {2,}/g, ' ')
    .replace(/^[ ·]+|[ ·]+$/g, '')
    .trim()
  if (!s) return '-'
  return s.length > max ? `${s.slice(0, max - 1)}…` : s
}

/** 呼叫 Cloud API 发一条消息。成功回 true,失败回 false(不 throw)。 */
async function waPost(payload: Record<string, unknown>): Promise<boolean> {
  if (!whatsappEnabled()) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS)
  try {
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${PHONE_NUMBER_ID}/messages`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', recipient_type: 'individual', ...payload }),
      signal: controller.signal,
    })
    if (res.ok) {
      const tpl = (payload as any)?.template?.name ?? (payload as any)?.type
      console.log('[whatsapp] sent', tpl, 'to …' + String((payload as any)?.to ?? '').slice(-4), await res.text().catch(() => ''))
      return true
    }
    console.error('[whatsapp] send failed', res.status, await res.text().catch(() => ''))
    return false
  } catch (err) {
    console.error('[whatsapp] send error', err)
    return false
  } finally {
    clearTimeout(timer)
  }
}

/** 发普通文字。只能在对方 24 小时内发过消息给公司号码时用(例如回复主管按的按钮)。 */
export function waSendText(to: string, text: string): Promise<boolean> {
  return waPost({ to, type: 'text', text: { preview_url: false, body: text.slice(0, 4000) } })
}

/** 发图片(用公开链接,WhatsApp 会去抓)。只能在 24 小时对话窗口内用。 */
export async function waSendImage(to: string, link: string, caption?: string): Promise<boolean> {
  return waPost({ to, type: 'image', image: { ...(await imageRef(link)), ...(caption ? { caption: caption.slice(0, 1000) } : {}) } })
}

/**
 * 我们自己产生的报表图片(余额、记录、本周…):先在服务器这边拿到「现在」的图,上传给 WhatsApp,用 media id 发。
 * 原因:如果只给 link,WhatsApp 可能用它缓存过的旧图,结果图片和文字的数字对不上。
 * 上传失败就退回用 link(至少还有图)。
 */
async function imageRef(link: string): Promise<{ id: string } | { link: string }> {
  const app = (process.env.APP_URL || '').replace(/\/+$/, '')
  if (!whatsappEnabled() || !app || !link.startsWith(app)) return { link }
  try {
    const img = await fetch(link, { cache: 'no-store' })
    if (!img.ok) return { link }
    const blob = new Blob([await img.arrayBuffer()], { type: img.headers.get('content-type') || 'image/png' })
    const form = new FormData()
    form.append('messaging_product', 'whatsapp')
    form.append('type', blob.type)
    form.append('file', blob, 'report.png')
    const res = await fetch(`https://graph.facebook.com/${API_VERSION}/${PHONE_NUMBER_ID}/media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${TOKEN}` },
      body: form,
    })
    const j = (await res.json().catch(() => ({}))) as { id?: string }
    if (res.ok && j.id) return { id: j.id }
    console.error('[whatsapp] media upload failed', res.status, JSON.stringify(j))
  } catch (err) {
    console.error('[whatsapp] media upload error', err)
  }
  return { link }
}

/** 发文件(例如 Excel)。只能在 24 小时对话窗口内用。 */
export function waSendDocument(to: string, link: string, filename: string, caption?: string): Promise<boolean> {
  return waPost({ to, type: 'document', document: { link, filename, ...(caption ? { caption: caption.slice(0, 1000) } : {}) } })
}

/** 发选单(最多 10 个选项)。对方点了之后,webhook 会收到 interactive.list_reply.id */
export function waSendList(to: string, body: string, buttonText: string, rows: { id: string; title: string; description?: string }[]): Promise<boolean> {
  return waPost({
    to,
    type: 'interactive',
    interactive: {
      type: 'list',
      body: { text: body.slice(0, 1024) },
      action: {
        button: buttonText.slice(0, 20),
        sections: [{ title: 'Options', rows: rows.slice(0, 10).map((r) => ({ id: r.id.slice(0, 200), title: r.title.slice(0, 24), ...(r.description ? { description: r.description.slice(0, 72) } : {}) })) }],
      },
    },
  })
}

/** 发最多 3 个按钮的消息。对方按了之后,webhook 收到 interactive.button_reply.id */
export async function waSendButtons(to: string, body: string, buttons: { id: string; title: string }[], footer?: string, headerImageUrl?: string): Promise<boolean> {
  const headerImage = headerImageUrl ? await imageRef(headerImageUrl) : null
  return waPost({
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      ...(headerImage ? { header: { type: 'image', image: headerImage } } : {}),
      body: { text: body.slice(0, 1024) },
      ...(footer ? { footer: { text: footer.slice(0, 60) } } : {}),
      action: { buttons: buttons.slice(0, 3).map((b) => ({ type: 'reply', reply: { id: b.id.slice(0, 256), title: b.title.slice(0, 20) } })) },
    },
  })
}

/** 发一个「打开链接」的按钮(cta_url)。只能在 24 小时对话窗口内用。 */
export function waSendLinkButton(to: string, body: string, buttonText: string, url: string, footer?: string): Promise<boolean> {
  return waPost({
    to,
    type: 'interactive',
    interactive: {
      type: 'cta_url',
      body: { text: body.slice(0, 1024) },
      ...(footer ? { footer: { text: footer.slice(0, 60) } } : {}),
      action: { name: 'cta_url', parameters: { display_text: buttonText.slice(0, 20), url } },
    },
  })
}

/** 发 WhatsApp Flow(表格)。flowName 是在 WhatsApp Manager 建好、已发布的 Flow 名称。 */
export function waSendFlow(to: string, p: { flowName: string; body: string; cta: string; screen: string; data: Record<string, unknown>; token: string }): Promise<boolean> {
  return waPost({
    to,
    type: 'interactive',
    interactive: {
      type: 'flow',
      body: { text: p.body.slice(0, 1024) },
      action: {
        name: 'flow',
        parameters: {
          flow_message_version: '3',
          flow_name: p.flowName,
          flow_token: p.token,
          flow_cta: p.cta.slice(0, 30),
          flow_action: 'navigate',
          flow_action_payload: { screen: p.screen, data: p.data },
        },
      },
    },
  })
}

/** 发已审核的模板消息(可以主动发) */
export function waSendTemplate(to: string, name: WaTemplateName, params: string[], buttonPayloads: string[] = []): Promise<boolean> {
  const components: Record<string, unknown>[] = []
  if (params.length > 0) {
    components.push({ type: 'body', parameters: params.map((p) => ({ type: 'text', text: waParam(p) })) })
  }
  buttonPayloads.forEach((payload, i) => {
    components.push({ type: 'button', sub_type: 'quick_reply', index: String(i), parameters: [{ type: 'payload', payload }] })
  })
  return waPost({ to, type: 'template', template: { name, language: { code: TEMPLATE_LANG }, components } })
}

/** 通知某一位员工(用 leave_update_v2 模板)。没填号码、已停用就跳过。 */
export async function waNotifyEmployee(employeeId: string, html: string): Promise<void> {
  if (!whatsappEnabled()) return
  try {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select('full_name, nickname, whatsapp_phone, is_active')
      .eq('id', employeeId)
      .maybeSingle()
    if (error || !data || data.is_active === false || !data.whatsapp_phone) return
    await waSendTemplate(data.whatsapp_phone, WA_TEMPLATES.update, [data.nickname?.trim() || data.full_name, htmlToWhatsApp(html).replace(/\*/g, '')])
  } catch (err) {
    console.error('[whatsapp] waNotifyEmployee error', err)
  }
}

/** 通知所有启用中、有填 WhatsApp 号码的负责人(excludeEmployeeId:不通知某人自己)。回传成功发了几条。 */
export async function waNotifyManagers(notice: WaManagerNotice, excludeEmployeeId?: string): Promise<number> {
  if (!whatsappEnabled()) {
    console.warn('[whatsapp] not configured (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID missing)')
    return 0
  }
  try {
    const { data, error } = await supabaseAdmin
      .from('employees')
      .select('id, whatsapp_phone')
      .eq('role', 'manager')
      .eq('is_active', true)
      .not('whatsapp_phone', 'is', null)
    if (error) {
      console.error('[whatsapp] load managers failed', error.message)
      return 0
    }
    const targets = (data || []).filter((m) => m.id !== excludeEmployeeId && m.whatsapp_phone)
    console.log('[whatsapp] notify managers:', targets.length, 'with WhatsApp number')
    const results = await Promise.allSettled(
      targets.map(async (m) => {
        const ok = await waSendTemplate(m.whatsapp_phone as string, notice.template, notice.params, notice.buttonPayloads)
        if (ok || !notice.fallback) return ok
        return waSendTemplate(m.whatsapp_phone as string, notice.fallback.template, notice.fallback.params, notice.buttonPayloads)
      })
    )
    return results.filter((r) => r.status === 'fulfilled' && r.value === true).length
  } catch (err) {
    console.error('[whatsapp] waNotifyManagers error', err)
    return 0
  }
}

/**
 * 下载对方发来的图片 / 文件(先用 media id 拿到临时网址,再带 token 下载)。
 * 超过 maxBytes 或失败就回 null。
 */
export async function waDownloadMedia(
  mediaId: string,
  maxBytes = 5 * 1024 * 1024
): Promise<{ data: Buffer; mime: string } | { error: 'too_big' | 'failed' }> {
  if (!whatsappEnabled() || !mediaId) return { error: 'failed' }
  try {
    const meta = await fetch(`https://graph.facebook.com/${API_VERSION}/${encodeURIComponent(mediaId)}`, {
      headers: { Authorization: `Bearer ${TOKEN}` },
    })
    if (!meta.ok) return { error: 'failed' }
    const info = (await meta.json()) as { url?: string; mime_type?: string; file_size?: number }
    if (!info.url) return { error: 'failed' }
    if (info.file_size && info.file_size > maxBytes) return { error: 'too_big' }
    const res = await fetch(info.url, { headers: { Authorization: `Bearer ${TOKEN}` } })
    if (!res.ok) return { error: 'failed' }
    const data = Buffer.from(await res.arrayBuffer())
    if (data.length > maxBytes) return { error: 'too_big' }
    return { data, mime: info.mime_type || res.headers.get('content-type') || 'application/octet-stream' }
  } catch (err) {
    console.error('[whatsapp] download media error', err)
    return { error: 'failed' }
  }
}

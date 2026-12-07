import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { fmtDays, fmtRange } from '@/lib/telegram'
import { applyDecisions, type DecisionAction } from '@/lib/leaveDecision'
import { LEAVE_TYPE_LABELS } from '@/lib/leaveRules'
import { waSendDocument, waSendImage, waSendList, waSendText } from '@/lib/whatsapp'
import { findEmployees, loadReportInputs, parseMonthArg, personDetailText, currentYearMonth, signedReportUrl } from '@/lib/waReports'

// WhatsApp Cloud API 的 Webhook(在 Meta 后台 Callback URL 填 https://<网站>/api/whatsapp/webhook)。
//
//   GET  :Meta 验证网址时呼叫一次,要回传 hub.challenge(verify token 要和 WHATSAPP_VERIFY_TOKEN 一样)
//   POST :有人发消息给公司号码、或按了通知上的按钮
//
// 处理的事:
//   · 负责人按「Approve / Confirm cancel」→ 直接完成
//   · 负责人按「Reject / Decline」→ 请他打字回复原因,收到后完成(和网页一样,拒绝一定要有原因)
//   · 其他人发任何消息 → 回一句说明 + 网站链接(这里不做打字请假,请假一律在网站)
//
// 安全:每个 POST 都要验证 X-Hub-Signature-256(用 App Secret 签名),对不上就拒绝,
// 否则任何人都能伪造"负责人按了批准"。
// 对于合法但不处理的内容一律回 200,否则 Meta 会一直重试。

export const dynamic = 'force-dynamic'

const BUTTON_ACTIONS: Record<string, DecisionAction> = {
  a: 'approve',
  r: 'reject',
  cc: 'confirm_cancellation',
  cd: 'decline_cancellation',
}
const PAYLOAD_RE = /^(a|r|cc|cd):([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/
const REASON_PROMPT_MINUTES = 30

const appUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '')

// ─── GET:网址验证 ────────────────────────────────────────────────────────────
export async function GET(request: NextRequest) {
  const q = new URL(request.url).searchParams
  const expected = process.env.WHATSAPP_VERIFY_TOKEN
  if (expected && q.get('hub.mode') === 'subscribe' && q.get('hub.verify_token') === expected) {
    return new NextResponse(q.get('hub.challenge') ?? '', { status: 200, headers: { 'Content-Type': 'text/plain' } })
  }
  return new NextResponse('Forbidden', { status: 403 })
}

// ─── POST:收到消息 ───────────────────────────────────────────────────────────
function signatureOk(raw: string, header: string | null): boolean {
  const secret = process.env.WHATSAPP_APP_SECRET
  if (!secret || !header?.startsWith('sha256=')) return false
  const expected = Buffer.from(`sha256=${createHmac('sha256', secret).update(raw, 'utf8').digest('hex')}`)
  const got = Buffer.from(header)
  return expected.length === got.length && timingSafeEqual(expected, got)
}

export async function POST(request: NextRequest) {
  const raw = await request.text()
  if (!signatureOk(raw, request.headers.get('x-hub-signature-256'))) {
    return NextResponse.json({ error: 'Forbidden' }, { status: 401 })
  }

  let body: any
  try {
    body = JSON.parse(raw)
  } catch {
    return NextResponse.json({ ok: true })
  }

  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      if (change?.field !== 'messages') continue
      for (const st of change?.value?.statuses ?? []) {
        // 消息发送状态(sent / delivered / read / failed);失败时 Meta 会附上原因
        const line = `[whatsapp] status ${st?.status} …${String(st?.recipient_id ?? '').slice(-4)}`
        if (st?.status === 'failed') console.error(line, JSON.stringify(st?.errors ?? []))
        else console.log(line)
      }
      for (const msg of change?.value?.messages ?? []) {
        try {
          await handleMessage(msg)
        } catch (err) {
          console.error('[whatsapp webhook] handle error', err)
        }
      }
    }
  }
  return NextResponse.json({ ok: true })
}

// ─── 处理一条消息 ────────────────────────────────────────────────────────────
type Manager = { id: string; name: string }

async function findEmployeeByPhone(phone: string) {
  const { data } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, role, is_active')
    .eq('whatsapp_phone', phone)
    .maybeSingle()
  if (!data || data.is_active === false) return null
  return data as { id: string; full_name: string; role: string; is_active: boolean }
}

async function handleMessage(msg: any) {
  const from: string = String(msg?.from ?? '').replace(/\D/g, '')
  if (!from) return

  // 按钮:模板的快速回复是 type 'button';互动消息的按钮是 interactive.button_reply
  const payload: string | undefined =
    msg?.type === 'button' ? msg?.button?.payload : msg?.type === 'interactive' ? msg?.interactive?.button_reply?.id : undefined

  const emp = await findEmployeeByPhone(from)
  const manager: Manager | null = emp && emp.role === 'manager' ? { id: emp.id, name: emp.full_name } : null

  if (payload) {
    const m = PAYLOAD_RE.exec(payload)
    if (m && manager) return handleButton(from, manager, BUTTON_ACTIONS[m[1]], m[2])
    if (m) return waSendText(from, 'Only managers can approve or reject leave.')
  }

  const text: string = msg?.type === 'text' ? String(msg?.text?.body ?? '').trim() : ''

  // 负责人之前按了「Reject / Decline」,这条文字就是原因
  if (manager && text && (await handleReasonReply(from, manager, text))) return

  // 负责人点了选单里的某个员工(余额 → 选名字)
  const listId: string | undefined = msg?.type === 'interactive' ? msg?.interactive?.list_reply?.id : undefined
  if (manager && listId?.startsWith('bal:')) return sendPersonDetail(from, listId.slice(4))

  // 负责人的查询指令:余额 / baki / balance、月报 / laporan / report
  if (manager && text && (await handleReportCommand(from, text))) return

  await sendHelp(from, !!manager, !!emp)
}

async function sendHelp(to: string, isManager: boolean, known: boolean) {
  const url = appUrl()
  const lines = ['🤖 E-Leave']
  if (!known) {
    lines.push('This number is not registered in E-Leave. Please ask HR to add your WhatsApp number.')
  } else {
    lines.push('This number only sends leave notifications. It cannot read your messages.')
    if (url) lines.push('', `Apply for leave / Mohon cuti / 申请请假:\n${url}/dashboard/apply`)
    if (isManager && url) lines.push('', `Pending approvals / 待批申请:\n${url}/approve`)
    if (isManager) {
      lines.push(
        '',
        '📊 *Reports / Laporan / 报表* — send:',
        '• *余额* / *baki* → annual leave balance of all staff',
        '• *余额 Ali* / *baki Ali* → one staff member in detail',
        '• *月报* / *laporan* → this month\'s Excel report',
        '• *月报 11* / *laporan 11* → November\'s Excel report'
      )
    }
  }
  await waSendText(to, lines.join('\n'))
}

// ─── 报表指令(只给负责人) ─────────────────────────────────────────────────────
const BALANCE_RE = /^(余额|餘額|baki|balance|bal)(?:\s+(.+))?$/i
const MONTH_RE = /^(月报|月報|报表|laporan|report)(?:\s+(.+))?$/i

async function handleReportCommand(from: string, text: string): Promise<boolean> {
  const t = text.trim().replace(/\s+/g, ' ')
  let m = BALANCE_RE.exec(t)
  if (m) {
    const who = (m[2] || '').trim()
    if (!who) {
      const { year } = currentYearMonth()
      const link = `${appUrl()}/reports`
      const ok = await waSendImage(
        from,
        signedReportUrl('balance', { year: String(year) }),
        `📊 Annual leave balance ${year}\nFull report / Laporan penuh: ${link}\n\nOne person: send "余额 name" / "baki nama"`
      )
      if (!ok) await waSendText(from, '⚠️ Could not create the report right now. Please try again or use the website.')
      return true
    }
    const inputs = await loadReportInputs(currentYearMonth().year)
    const found = findEmployees(inputs, who)
    if (found.length === 0) {
      await waSendText(from, `No staff found for "${who}". Try part of the name, e.g. "余额 Ali", or the staff no., e.g. "余额 #12".`)
    } else if (found.length === 1) {
      await waSendText(from, personDetailText(inputs, found[0].id) ?? 'Not found.')
    } else {
      await waSendList(
        from,
        `${found.length} staff match "${who}". Pick one:${found.length > 10 ? ' (first 10 shown — type more of the name to narrow it down)' : ''}`,
        'Choose staff',
        found.slice(0, 10).map((e) => ({ id: `bal:${e.id}`, title: e.full_name, description: e.employee_no ? `#${e.employee_no}` : undefined }))
      )
    }
    return true
  }

  m = MONTH_RE.exec(t)
  if (m) {
    const ym = parseMonthArg(m[2] || '')
    if (!ym) {
      await waSendText(from, 'Please write the month as a number, e.g. "月报 11" or "laporan 2026-11".')
      return true
    }
    const mm = String(ym.month).padStart(2, '0')
    const ok = await waSendDocument(
      from,
      signedReportUrl('month', { year: String(ym.year), month: String(ym.month) }),
      `Leave-Report-${ym.year}-${mm}.xlsx`,
      `📄 Leave report ${ym.year}-${mm}\nSheets: Summary · Annual leave by month · Details`
    )
    if (!ok) await waSendText(from, '⚠️ Could not create the report right now. Please try again or use the website.')
    return true
  }
  return false
}

async function sendPersonDetail(to: string, empId: string) {
  const inputs = await loadReportInputs(currentYearMonth().year)
  await waSendText(to, personDetailText(inputs, empId) ?? 'Staff not found.')
}

function summary(app: { leave_type: string; start_date: string; end_date: string; total_days: number; is_half_day: boolean; half_day_period: string | null }) {
  return `${LEAVE_TYPE_LABELS[app.leave_type] ?? app.leave_type}, ${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
}

async function handleButton(from: string, manager: Manager, action: DecisionAction, applicationId: string) {
  // 先确认这笔申请现在还能处理(可能已被别的负责人、或在网页 / Telegram 处理掉了)
  const { data: app } = await supabaseAdmin
    .from('leave_applications')
    .select('id, employee_id, status, cancellation_status, leave_type, start_date, end_date, total_days, is_half_day, half_day_period')
    .eq('id', applicationId)
    .maybeSingle()

  const actionable =
    !!app && ((action === 'approve' || action === 'reject') ? app.status === 'pending' : app.cancellation_status === 'requested')
  if (!app || !actionable) {
    await waSendText(from, 'ℹ️ This request has already been handled. Nothing was changed.')
    return
  }

  const { data: emp } = await supabaseAdmin.from('employees').select('full_name').eq('id', app.employee_id).maybeSingle()
  const who = emp?.full_name ?? 'the employee'

  // 批准 / 确认取消:不需要原因,一键完成
  if (action === 'approve' || action === 'confirm_cancellation') {
    try {
      const result = await applyDecisions({
        managerId: manager.id, managerName: manager.name, action, ids: [applicationId], reason: '', via: 'whatsapp',
      })
      const done = action === 'approve' ? `✅ Approved: ${who}, ${summary(app)}.` : `✅ Cancellation confirmed: ${who}, ${summary(app)}.`
      await waSendText(from, result.updated > 0 ? `${done}\n${who} has been notified.` : 'ℹ️ This request has already been handled. Nothing was changed.')
    } catch {
      await waSendText(from, '⚠️ Something went wrong. Please use the website.')
    }
    return
  }

  // 拒绝 / 不同意取消:先问原因(和网页规则一样)。记下来,等他下一条文字。
  await supabaseAdmin.from('whatsapp_reason_prompts').upsert({
    wa_id: from,
    leave_application_id: applicationId,
    action,
    created_at: new Date().toISOString(),
  })
  const verb = action === 'reject' ? 'rejecting' : 'declining the cancellation of'
  await waSendText(
    from,
    `✍️ Please type the reason for ${verb} ${who}'s leave (${summary(app)}) and send it.\n\nSend "skip" to stop without changing anything.`
  )
}

/** 负责人在「请输入原因」之后打的字。是的话处理并回 true。 */
async function handleReasonReply(from: string, manager: Manager, text: string): Promise<boolean> {
  const { data: prompt } = await supabaseAdmin
    .from('whatsapp_reason_prompts')
    .select('leave_application_id, action, created_at')
    .eq('wa_id', from)
    .maybeSingle()
  if (!prompt) return false

  // 用掉就删,避免同一个提示被重复使用
  await supabaseAdmin.from('whatsapp_reason_prompts').delete().eq('wa_id', from)

  if (Date.now() - new Date(prompt.created_at).getTime() > REASON_PROMPT_MINUTES * 60_000) {
    await waSendText(from, '⏱️ That request for a reason has expired. Please tap the button on the notification again, or use the website.')
    return true
  }
  if (/^(skip|cancel|batal|取消)$/i.test(text)) {
    await waSendText(from, 'OK, nothing was changed.')
    return true
  }

  try {
    const result = await applyDecisions({
      managerId: manager.id,
      managerName: manager.name,
      action: prompt.action as DecisionAction,
      ids: [prompt.leave_application_id],
      reason: text.slice(0, 300),
      via: 'whatsapp',
    })
    await waSendText(
      from,
      result.updated > 0 ? '✅ Done. The employee has been notified.' : 'ℹ️ This request has already been handled, so nothing was changed.'
    )
  } catch {
    await waSendText(from, '⚠️ Something went wrong. Please use the website.')
  }
  return true
}

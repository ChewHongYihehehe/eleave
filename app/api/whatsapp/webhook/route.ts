import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { fmtDays, fmtRange } from '@/lib/telegram'
import { applyDecisions, type DecisionAction } from '@/lib/leaveDecision'
import { LEAVE_TYPE_LABELS } from '@/lib/leaveRules'
import { handleMcMedia, attachMcFromChat, cancelMcFromChat, MC_PICK_RE, MC_CANCEL_RE } from '@/lib/waMc'
import { waSendButtons, waSendDocument, waSendImage, waSendList, waSendText } from '@/lib/whatsapp'
import { findEmployees, undecidedInMonth, loadReportInputs, parseMonthArg, personCard, personCaption, personDetailText, currentYearMonth, signedReportUrl } from '@/lib/waReports'
import {
  findEmployeeByPhone, sendMenu, sendApplyForm, handleApplySubmit, sendMyBalance, sendMyRecords, sendCancelChoices,
  askCancelConfirm, doCancel, sendPending, sendWhoIsOff, EMP_LIST_RE, EMP_CONFIRM_RE, type WaEmployee,
  parseApplyText, askLeaveType, askDuration, askConfirm, submitFromChat, decodeReason,
  APPLY_START_RE, APPLY_TYPE_RE, APPLY_DUR_RE, APPLY_OK_RE,
  APPLY_REASON_NO_RE, APPLY_REASON_YES_RE, APPLY_STARTDATE_RE, APPLY_ENDDATE_RE, APPLY_OTHEREND_RE,
  askEndDate, askTypedDate, askReasonStep, startReasonTyping, handleSessionText, clearSession,
  sendStaffPicker, sendReportChoice, STAFF_PAGE_RE, REPORT_RE, sendApplyChatStart,
} from '@/lib/waSelfService'

// WhatsApp Cloud API 的 Webhook(在 Meta 后台 Callback URL 填 https://<网站>/api/whatsapp/webhook)。
//
//   GET  :Meta 验证网址时呼叫一次,要回传 hub.challenge(verify token 要和 WHATSAPP_VERIFY_TOKEN 一样)
//   POST :有人发消息给公司号码、或按了通知上的按钮
//
// 处理的事:
//   · 负责人按「Approve / Confirm cancel」→ 直接完成
//   · 负责人按「Reject / Decline」→ 请他打字回复原因,收到后完成(和网页一样,拒绝一定要有原因)
//   · 员工:请假(WhatsApp 表格)、查余额、看记录、取消 —— 见 lib/waSelfService.ts
//   · 负责人:待审批、今天/本周谁请假、余额图片、月报 Excel
//   · 看不懂的消息 → 回选单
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

const WORDS = {
  apply: /^(请假|申请|申请请假|cuti|mohon|mohon cuti|apply|leave)$/i,
  applyWithDate: /^(请假|cuti|mohon cuti|mohon|apply|leave)\s+(.+)$/i,
  myBalance: /^(我的余额|baki saya|my balance|mybal)$/i,
  records: /^(记录|我的记录|rekod|records?|history|sejarah)$/i,
  cancel: /^(取消|撤回|batal|cancel)$/i,
  pending: /^(待审批|待批|pending|menunggu|approve|lulus)$/i,
  today: /^(今天|hari ini|today)$/i,
  week: /^(本周|这星期|这周|minggu ini|this week|week)$/i,
  allBalance: /^(全员余额|baki semua|all balance)$/i,
  pick: /^(pilih|choose|选|选日期)$/i,
  menu: /^(hi|hello|hai|helo|hey|menu|start|salam|assalamualaikum|你好|菜单|选单)$/i,
}

async function handleMessage(msg: any) {
  const from: string = String(msg?.from ?? '').replace(/\D/g, '')
  if (!from) return

  const emp: WaEmployee | null = await findEmployeeByPhone(from)
  if (!emp) return sendMenu(from, null)
  const manager: Manager | null = emp.role === 'manager' ? { id: emp.id, name: emp.full_name } : null

  // 表格(Flow)送出
  if (msg?.type === 'interactive' && msg?.interactive?.type === 'nfm_reply') {
    return handleApplySubmit(from, emp, String(msg?.interactive?.nfm_reply?.response_json ?? ''))
  }

  // 员工直接发 MC 照片 / PDF
  if (msg?.type === 'image' || msg?.type === 'document') return handleMcMedia(from, emp, msg)

  // 按钮(模板快速回复 type 'button';互动按钮 button_reply)和选单(list_reply)一起处理
  const choice: string | undefined =
    msg?.type === 'button'
      ? msg?.button?.payload
      : msg?.type === 'interactive'
        ? msg?.interactive?.button_reply?.id ?? msg?.interactive?.list_reply?.id
        : undefined

  if (choice) {
    const m = PAYLOAD_RE.exec(choice)
    if (m && manager) return handleButton(from, manager, BUTTON_ACTIONS[m[1]], m[2])
    if (m) return waSendText(from, 'Only managers can approve or reject leave.')

    // 员工:取消
    const c = EMP_CONFIRM_RE.exec(choice)
    if (c) return doCancel(from, emp, c[1] as 'wd' | 'rq' | 'wc', c[2])
    if (choice === 'ec:no') {
      await clearSession(from)
      return waSendText(from, 'OK, nothing was changed. / Tiada perubahan.')
    }
    const l = EMP_LIST_RE.exec(choice)
    if (l) return askCancelConfirm(from, emp, l[1] as 'wd' | 'rq' | 'wc', l[2])

    // 员工:请假的每一步
    let ap = APPLY_STARTDATE_RE.exec(choice)
    if (ap) return askEndDate(from, ap[1])
    ap = APPLY_ENDDATE_RE.exec(choice)
    if (ap) return askLeaveType(from, ap[1], ap[2], '')
    ap = APPLY_OTHEREND_RE.exec(choice)
    if (ap) return askTypedDate(from, ap[1])
    if (choice === 'ap:other') return askTypedDate(from)
    ap = APPLY_START_RE.exec(choice)
    if (ap) return askLeaveType(from, ap[1], ap[2], '')
    ap = APPLY_TYPE_RE.exec(choice)
    if (ap) return askDuration(from, emp, ap[1], ap[2], ap[3], decodeReason(ap[4]))
    ap = APPLY_DUR_RE.exec(choice)
    if (ap) {
      const r = decodeReason(ap[5])
      return r ? askConfirm(from, emp, ap[1], ap[2], ap[3], ap[4], r) : askReasonStep(from, ap[1], ap[2], ap[3], ap[4])
    }
    ap = APPLY_REASON_NO_RE.exec(choice)
    if (ap) return askConfirm(from, emp, ap[1], ap[2], ap[3], ap[4], '')
    ap = APPLY_REASON_YES_RE.exec(choice)
    if (ap) return startReasonTyping(from, ap[1], ap[2], ap[3], ap[4])
    ap = APPLY_OK_RE.exec(choice)
    if (ap) return submitFromChat(from, emp, ap[1], ap[2], ap[3], ap[4], decodeReason(ap[5]))

    // 补交 MC
    const mcp = MC_PICK_RE.exec(choice)
    if (mcp) return attachMcFromChat(from, emp, mcp[1], mcp[2])
    const mcx = MC_CANCEL_RE.exec(choice)
    if (mcx) return cancelMcFromChat(from, emp, mcx[1])

    // 主选单
    if (choice === 'm:apply') return sendApplyForm(from, emp)
    if (choice === 'm:bal') return sendMyBalance(from, emp)
    if (choice === 'm:rec') return sendMyRecords(from, emp)
    if (choice === 'm:cancel') return sendCancelChoices(from, emp)
    if (choice === 'm:mc') {
      await waSendText(from, '📎 Hantar gambar MC (atau PDF) terus di sini. Saya akan tanya untuk cuti sakit yang mana.\n\nJust send the MC photo (or PDF) here. I will ask which sick leave it is for.')
      return
    }
    if (manager) {
      if (choice === 'm:pending') return sendPending(from, emp)
      if (choice === 'm:today') return sendWhoIsOff(from, 'today')
      if (choice === 'm:week') return sendWhoIsOff(from, 'week')
      if (choice === 'm:allbal') { await handleReportCommand(from, '余额'); return }
      if (choice === 'm:staff') return sendStaffPicker(from, 0)
      if (choice === 'm:report') return sendReportChoice(from)
      const sp = STAFF_PAGE_RE.exec(choice)
      if (sp) return sendStaffPicker(from, Number(sp[1]))
      if (choice.startsWith('bal:')) return sendPersonDetail(from, choice.slice(4))
      const rp = REPORT_RE.exec(choice)
      if (rp) { await handleReportCommand(from, `月报 ${rp[1]}-${rp[2]}`); return }
      const rf = REPORT_FORCE_RE.exec(choice)
      if (rf) { await handleReportCommand(from, `月报 ${rf[1]}-${rf[2]}`, true); return }
    }
  }

  const text: string = msg?.type === 'text' ? String(msg?.text?.body ?? '').trim() : ''

  // 负责人之前按了「Reject / Decline」,这条文字就是原因
  if (manager && text && (await handleReasonReply(from, manager, text))) return

  if (text) {
    const t = text.replace(/\s+/g, ' ').trim()
    if (WORDS.menu.test(t)) {
      await clearSession(from)
      return sendMenu(from, emp)
    }
    // 正在「打原因」或「打日期」
    if (await handleSessionText(from, emp, t)) return
    if (WORDS.apply.test(t)) return sendApplyForm(from, emp)
    if (WORDS.pick.test(t)) return sendApplyChatStart(from, emp)
    const aw = WORDS.applyWithDate.exec(t)
    if (aw) {
      const parsed = parseApplyText(aw[2])
      if (parsed) return askLeaveType(from, parsed.start, parsed.end, parsed.reason)
      await waSendText(from, "⚠️ I couldn't read the date. Example: *cuti 22/12* or *cuti 22/12-24/12*.\nTarikh tidak difahami. Contoh: *cuti 22/12*.")
      return
    }
    if (WORDS.records.test(t)) return sendMyRecords(from, emp)
    if (WORDS.cancel.test(t)) return sendCancelChoices(from, emp)
    if (WORDS.myBalance.test(t)) return sendMyBalance(from, emp)
    if (manager) {
      if (WORDS.pending.test(t)) return sendPending(from, emp)
      if (WORDS.today.test(t)) return sendWhoIsOff(from, 'today')
      if (WORDS.week.test(t)) return sendWhoIsOff(from, 'week')
      if (WORDS.allBalance.test(t) && (await handleReportCommand(from, '余额'))) return
      // 余额 / 余额 Ali / 月报 / 月报 11
      if (await handleReportCommand(from, t)) return
    } else if (BALANCE_RE.test(t)) {
      // 员工发「余额」只看得到自己的
      return sendMyBalance(from, emp)
    }
  }

  await sendMenu(from, emp)
}

// ─── 报表指令(只给负责人) ─────────────────────────────────────────────────────
const BALANCE_RE = /^(余额|餘額|baki|balance|bal)(?:\s+(.+))?$/i
const REPORT_FORCE_RE = /^repf:(\d{4})-(\d{2})$/
const MONTH_NAMES = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']
const MONTH_RE = /^(月报|月報|报表|laporan|report)(?:\s+(.+))?$/i

async function handleReportCommand(from: string, text: string, force = false): Promise<boolean> {
  const t = text.trim().replace(/\s+/g, ' ')
  let m = BALANCE_RE.exec(t)
  if (m) {
    const who = (m[2] || '').trim()
    if (!who) {
      const { year } = currentYearMonth()
      // 不放网站链接(网站要登录);要看更详细的,用下面两个按钮,全部留在 WhatsApp 里
      const ok = await waSendImage(
        from,
        signedReportUrl('balance', { year: String(year) }),
        `📊 Baki cuti tahunan ${year} · Annual leave balance · 年假余额`
      )
      if (!ok) {
        await waSendText(from, '⚠️ Laporan tidak dapat dibuat sekarang. Sila cuba lagi. / Could not create the report, please try again.')
        return true
      }
      await waSendButtons(
        from,
        'Mahu lihat lebih lanjut? / More details?',
        [
          { id: 'm:staff', title: '👤 Butiran seorang' },
          { id: 'm:report', title: '📄 Laporan Excel' },
        ]
      )
      return true
    }
    const inputs = await loadReportInputs(currentYearMonth().year)
    const found = findEmployees(inputs, who)
    if (found.length === 0) {
      await waSendText(from, `No staff found for "${who}". Try part of the name, e.g. "余额 Ali", or the staff no., e.g. "余额 #12".`)
    } else if (found.length === 1) {
      await sendPersonDetail(from, found[0].id)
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
    // 这个月还有没定案的申请:先提醒,不要在负责人不知道的情况下发出去
    if (!force) {
      const u = await undecidedInMonth(ym.year, ym.month)
      if (u.pending + u.cancels > 0) {
        const parts = [
          u.pending ? `${u.pending} permohonan menunggu kelulusan / pending approval` : '',
          u.cancels ? `${u.cancels} permohonan batal / cancellation request${u.cancels > 1 ? 's' : ''}` : '',
        ].filter(Boolean)
        await waSendButtons(
          from,
          `⚠️ ${MONTH_NAMES[ym.month - 1]} ${ym.year} masih ada:\n• ${parts.join('\n• ')}\n\nLaporan hanya mengira cuti yang sudah diluluskan. Selesaikan dahulu?\nThe report only counts approved leave. Handle these first?`,
          [
            { id: 'm:pending', title: '✅ Semak dahulu' },
            { id: `repf:${ym.year}-${mm}`, title: '📄 Hantar laporan' },
          ]
        )
        return true
      }
    }
    const ok = await waSendDocument(
      from,
      signedReportUrl('month', { year: String(ym.year), month: String(ym.month) }),
      `Leave-Report-${ym.year}-${mm}.xlsx`,
      `📄 Laporan cuti / Leave report ${ym.year}-${mm}\nCuti yang diluluskan sahaja · Approved leave only\nSummary · Annual Leave · Details`
    )
    if (!ok) await waSendText(from, '⚠️ Laporan tidak dapat dibuat sekarang. Sila cuba lagi. / Could not create the report, please try again.')
    return true
  }
  return false
}

async function sendPersonDetail(to: string, empId: string) {
  const { year } = currentYearMonth()
  const inputs = await loadReportInputs(year, { includeManagers: true })
  const card = personCard(inputs, empId)
  if (!card) {
    await waSendText(to, 'Staff not found. / Pekerja tidak dijumpai.')
    return
  }
  // 先发图片;图片失败就退回文字版
  const ok = await waSendImage(to, signedReportUrl('person', { id: empId, year: String(year) }), personCaption(card))
  if (!ok) await waSendText(to, personDetailText(inputs, empId) ?? 'Staff not found.')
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

import type { AdminKind } from '@/lib/waAdminLink'
import { NextRequest, NextResponse } from 'next/server'
import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { fmtDays, fmtRange } from '@/lib/notify'
import { applyDecisions, type DecisionAction } from '@/lib/leaveDecision'
import { handleMcMedia, attachMcFromChat, cancelMcFromChat, MC_PICK_RE, MC_CANCEL_RE } from '@/lib/waMc'
import { waSendButtons, waSendDocument, waSendImage, waSendList, waSendText } from '@/lib/whatsapp'
import { findEmployees, undecidedInMonth, loadReportInputs, parseMonthArg, personCard, personCaption, personDetailText, currentYearMonth, signedReportUrl } from '@/lib/waReports'
import {
  findEmployeeByPhone, sendMenu, sendManagerMenu, sendApplyForm, sendMyBalance, sendMyRecords,
  sendPending, sendWhoIsOff, EMP_LIST_RE, EMP_CONFIRM_RE, type WaEmployee,
  sendStaffPicker, sendReportChoice, STAFF_PAGE_RE, REPORT_RE, sendRecordForm,
} from '@/lib/waSelfService'
import {
  isOwner, sendAdminMenu, sendAdminStaffPicker, sendAdminStaffActions, askNewPhone, handleAdminText, askStopConfirm, doStop,
  ADM_PICK_RE, ADM_PHONE_RE, ADM_STOP_RE, ADM_STOP_OK_RE, ADM_LINK_RE, sendAdminLink,
} from '@/lib/waAdmin'
import { BULAN, T, jenis } from '@/lib/waText'

// WhatsApp Cloud API 的 Webhook(在 Meta 后台 Callback URL 填 https://<网站>/api/whatsapp/webhook)。
//
//   GET  :Meta 验证网址时呼叫一次,要回传 hub.challenge(verify token 要和 WHATSAPP_VERIFY_TOKEN 一样)
//   POST :有人发消息给公司号码、或按了通知上的按钮
//
// 全部用马来文。员工请假只用网页表格链接(见 lib/waSelfService.ts → sendApplyForm)。
//   · 负责人按「Luluskan / Sahkan batal」→ 直接完成
//   · 负责人按「Tolak / Tolak batal」→ 请他打字回复原因,收到后完成(和网页一样,拒绝一定要有原因)
//   · 员工发照片 / PDF → 补交 MC(lib/waMc.ts)
//   · 老板账号:Tetapan(lib/waAdmin.ts)
//   · 看不懂的消息 → 回选单
//
// 安全:每个 POST 都要验证 X-Hub-Signature-256(用 App Secret 签名),对不上就拒绝,
// 否则任何人都能伪造"负责人按了批准"。合法但不处理的内容一律回 200,否则 Meta 会一直重试。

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

// 打字的捷径(给熟手用;员工说明只教用选单)
const WORDS = {
  menu: /^(hi|hello|hai|helo|hey|menu|start|salam|assalamualaikum|你好|菜单)$/i,
  apply: /^(cuti|mohon|mohon cuti|apply|leave|请假)$/i,
  myBalance: /^(baki saya|my balance)$/i,
  records: /^(rekod|records?|sejarah)$/i,
  cancel: /^(batal|cancel)$/i,
  pending: /^(menunggu|pending|lulus)$/i,
  today: /^(hari ini|today)$/i,
  week: /^(minggu ini|this week|week)$/i,
}

const T_NO_CANCEL = 'Untuk batalkan cuti, sila hubungi HR. HR akan uruskan untuk anda.'

async function handleMessage(msg: any) {
  const from: string = String(msg?.from ?? '').replace(/\D/g, '')
  if (!from) return

  const emp: WaEmployee | null = await findEmployeeByPhone(from)
  if (!emp) return sendMenu(from, null)
  const manager: Manager | null = emp.role === 'manager' ? { id: emp.id, name: emp.full_name } : null
  const owner = isOwner(emp)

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
    if (m) return waSendText(from, 'Hanya pengurus boleh meluluskan atau menolak cuti.')

    if (choice === 'ec:no') {
      await supabaseAdmin.from('whatsapp_sessions').delete().eq('wa_id', from)
      return waSendText(from, T.tiadaPerubahan)
    }

    // 员工:取消
    // 员工不再在 WhatsApp 取消假期(旧消息的按钮也一样)
    if (EMP_CONFIRM_RE.test(choice) || EMP_LIST_RE.test(choice)) return waSendText(from, T_NO_CANCEL)

    // 补交 MC
    const mcp = MC_PICK_RE.exec(choice)
    if (mcp) return attachMcFromChat(from, emp, mcp[1], mcp[2])
    const mcx = MC_CANCEL_RE.exec(choice)
    if (mcx) return cancelMcFromChat(from, emp, mcx[1])

    // 主选单
    if (choice === 'm:menu') return sendMenu(from, emp)
    if (choice === 'm:apply') return sendApplyForm(from, emp)
    if (choice === 'm:bal') return sendMyBalance(from, emp)
    if (choice === 'm:rec') return sendMyRecords(from, emp)
    if (choice === 'm:cancel') return waSendText(from, T_NO_CANCEL)
    if (choice === 'm:mc') return waSendText(from, '📎 Hantar gambar MC (atau PDF) terus di sini. Saya akan tanya untuk cuti sakit yang mana.')

    if (manager) {
      if (choice === 'm:pending') return sendPending(from, emp)
      if (choice === 'm:recmc') return sendRecordForm(from, emp)
      if (choice === 'm:mgr') return sendManagerMenu(from)
      if (choice === 'm:today') return sendWhoIsOff(from, 'today')
      if (choice === 'm:week') return sendWhoIsOff(from, 'week')
      if (choice === 'm:allbal') return void (await handleReportCommand(from, 'baki'))
      if (choice === 'm:staff') return sendStaffPicker(from, 0, 'bal')
      if (choice === 'm:report') return sendReportChoice(from)
      if (choice.startsWith('bal:')) return sendPersonDetail(from, choice.slice(4))
      const rp = REPORT_RE.exec(choice)
      if (rp) return void (await handleReportCommand(from, `laporan ${rp[1]}-${rp[2]}`))
      const rf = REPORT_FORCE_RE.exec(choice)
      if (rf) return void (await handleReportCommand(from, `laporan ${rf[1]}-${rf[2]}`, true))
    }

    // 翻页(负责人看详情 / 老板管理)
    const sp = STAFF_PAGE_RE.exec(choice)
    if (sp && sp[1] === 'bal' && manager) return sendStaffPicker(from, Number(sp[2]), 'bal')
    if (sp && sp[1] === 'adm' && owner) return sendAdminMenu(from)

    // 老板:Tetapan
    if (owner) {
      if (choice === 'm:admin') return sendAdminMenu(from)
      const al = ADM_LINK_RE.exec(choice)
      if (al) return sendAdminLink(from, emp, al[1] as AdminKind)
      // 旧消息里的管理按钮(Urus pekerja / Tukar nombor / Berhenti kerja ...)全部改成重新发 Tetapan 选单,
      // 不再用对话一步一步问,避免卡在「请输入号码」里出不来
      if (choice.startsWith('m:adm') || ADM_PICK_RE.test(choice) || ADM_PHONE_RE.test(choice) || ADM_STOP_RE.test(choice) || ADM_STOP_OK_RE.test(choice)) {
        return sendAdminMenu(from)
      }
    }
  }

  const text: string = msg?.type === 'text' ? String(msg?.text?.body ?? '').trim() : ''

  // 负责人之前按了「Tolak」,这条文字就是原因
  if (manager && text && (await handleReasonReply(from, manager, text))) return
  // 以前「Tukar nombor」留下的对话状态:直接清掉,不再拦截任何文字
  if (owner && text) await supabaseAdmin.from('whatsapp_sessions').delete().eq('wa_id', from).eq('kind', 'admin_phone')

  if (text) {
    const t = text.replace(/\s+/g, ' ').trim()
    if (WORDS.menu.test(t)) return sendMenu(from, emp)
    if (WORDS.apply.test(t)) return sendApplyForm(from, emp)
    if (WORDS.records.test(t)) return sendMyRecords(from, emp)
    if (WORDS.cancel.test(t)) return waSendText(from, T_NO_CANCEL)
    if (WORDS.myBalance.test(t)) return sendMyBalance(from, emp)
    if (manager) {
      if (WORDS.pending.test(t)) return sendPending(from, emp)
      if (WORDS.today.test(t)) return sendWhoIsOff(from, 'today')
      if (WORDS.week.test(t)) return sendWhoIsOff(from, 'week')
      // baki / baki Ali / laporan / laporan 11
      if (await handleReportCommand(from, t)) return
    } else if (BALANCE_RE.test(t)) {
      // 员工发「baki」只看得到自己的
      return sendMyBalance(from, emp)
    }
  }

  await sendMenu(from, emp)
}

// ─── 报表指令(只给负责人) ─────────────────────────────────────────────────────
const BALANCE_RE = /^(baki|balance|余额)(?:\s+(.+))?$/i
const REPORT_FORCE_RE = /^repf:(\d{4})-(\d{2})$/
const MONTH_RE = /^(laporan|report|月报)(?:\s+(.+))?$/i

async function handleReportCommand(from: string, text: string, force = false): Promise<boolean> {
  const t = text.trim().replace(/\s+/g, ' ')
  let m = BALANCE_RE.exec(t)
  if (m) {
    const who = (m[2] || '').trim()
    if (!who) {
      const { year } = currentYearMonth()
      // 不放网站链接(网站要登录);要看更详细的,用下面两个按钮,全部留在 WhatsApp 里
      const ok = await waSendImage(from, signedReportUrl('balance', { year: String(year) }), `📊 Baki cuti tahunan ${year}`)
      if (!ok) {
        await waSendText(from, T.gagal)
        return true
      }
      await waSendButtons(from, 'Mahu lihat lebih lanjut?', [
        { id: 'm:staff', title: '👤 Butiran seorang' },
        { id: 'm:report', title: '📄 Laporan Excel' },
      ])
      return true
    }
    const inputs = await loadReportInputs(currentYearMonth().year)
    const found = findEmployees(inputs, who)
    if (found.length === 0) {
      await waSendText(from, `Tiada pekerja bernama "${who}". Cuba sebahagian nama, cth "baki Ali", atau nombor pekerja, cth "baki #12".`)
    } else if (found.length === 1) {
      await sendPersonDetail(from, found[0].id)
    } else {
      await waSendList(
        from,
        `${found.length} pekerja sepadan dengan "${who}". Pilih seorang:${found.length > 10 ? ' (10 yang pertama — taip nama lebih panjang)' : ''}`,
        'Pilih',
        found.slice(0, 10).map((e) => ({ id: `bal:${e.id}`, title: e.full_name }))
      )
    }
    return true
  }

  m = MONTH_RE.exec(t)
  if (m) {
    const ym = parseMonthArg(m[2] || '')
    if (!ym) {
      await waSendText(from, 'Sila tulis bulan sebagai nombor, cth "laporan 11" atau "laporan 2026-11".')
      return true
    }
    const mm = String(ym.month).padStart(2, '0')
    // 这个月还有没定案的申请:先提醒,不要在负责人不知道的情况下发出去
    if (!force) {
      const u = await undecidedInMonth(ym.year, ym.month)
      if (u.pending + u.cancels > 0) {
        const parts = [
          u.pending ? `${u.pending} permohonan menunggu kelulusan` : '',
          u.cancels ? `${u.cancels} permintaan batal` : '',
        ].filter(Boolean)
        await waSendButtons(
          from,
          `⚠️ ${BULAN[ym.month - 1]} ${ym.year} masih ada:\n• ${parts.join('\n• ')}\n\nLaporan hanya mengira cuti yang sudah diluluskan. Selesaikan dahulu?`,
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
      `📄 Laporan cuti ${BULAN[ym.month - 1]} ${ym.year}\nCuti yang diluluskan sahaja`
    )
    if (!ok) await waSendText(from, T.gagal)
    return true
  }
  return false
}

async function sendPersonDetail(to: string, empId: string) {
  const { year } = currentYearMonth()
  const inputs = await loadReportInputs(year, { includeManagers: true })
  const card = personCard(inputs, empId)
  if (!card) {
    await waSendText(to, 'Pekerja tidak dijumpai.')
    return
  }
  // 先发图片;图片失败就退回文字版
  const ok = await waSendImage(to, signedReportUrl('person', { id: empId, year: String(year) }), personCaption(card))
  if (!ok) await waSendText(to, personDetailText(inputs, empId) ?? 'Pekerja tidak dijumpai.')
}

function summary(app: { leave_type: string; start_date: string; end_date: string; total_days: number; is_half_day: boolean; half_day_period: string | null }) {
  return `${jenis(app.leave_type)}, ${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
}

async function handleButton(from: string, manager: Manager, action: DecisionAction, applicationId: string) {
  // 先确认这笔申请现在还能处理(可能已被别的负责人、或在网页处理掉了)
  const { data: app } = await supabaseAdmin
    .from('leave_applications')
    .select('id, employee_id, status, cancellation_status, leave_type, start_date, end_date, total_days, is_half_day, half_day_period')
    .eq('id', applicationId)
    .maybeSingle()

  const actionable =
    !!app && ((action === 'approve' || action === 'reject') ? app.status === 'pending' : app.cancellation_status === 'requested')
  if (!app || !actionable) {
    await waSendText(from, T.sudahDiproses)
    return
  }

  const { data: emp } = await supabaseAdmin.from('employees').select('full_name').eq('id', app.employee_id).maybeSingle()
  const who = emp?.full_name ?? 'pekerja'

  // 批准 / 确认取消:不需要原因,一键完成
  if (action === 'approve' || action === 'confirm_cancellation') {
    try {
      const result = await applyDecisions({
        managerId: manager.id, managerName: manager.name, action, ids: [applicationId], reason: '', via: 'whatsapp',
      })
      const done = action === 'approve' ? `✅ Diluluskan: ${who}, ${summary(app)}.` : `✅ Pembatalan disahkan: ${who}, ${summary(app)}.`
      await waSendText(from, result.updated > 0 ? `${done}\n${who} telah dimaklumkan.` : T.sudahDiproses)
    } catch {
      await waSendText(from, T.gagal)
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
  const what = action === 'reject' ? 'menolak permohonan cuti' : 'menolak permintaan batal'
  await waSendText(from, `✍️ Sila taip sebab ${what} ${who} (${summary(app)}) dan hantar.\n\nTaip *batal* untuk berhenti tanpa sebarang perubahan.`)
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

  // 打「menu / hi」= 不想写原因了,不要把它当成拒绝原因
  if (WORDS.menu.test(text.replace(/\s+/g, ' ').trim())) {
    await waSendText(from, T.tiadaPerubahan)
    return false
  }

  if (Date.now() - new Date(prompt.created_at).getTime() > REASON_PROMPT_MINUTES * 60_000) {
    await waSendText(from, '⏱️ Masa tamat. Sila tekan butang pada notifikasi sekali lagi.')
    return true
  }
  if (/^(batal|skip|cancel)$/i.test(text)) {
    await waSendText(from, T.tiadaPerubahan)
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
    await waSendText(from, result.updated > 0 ? '✅ Selesai. Pekerja telah dimaklumkan.' : T.sudahDiproses)
  } catch {
    await waSendText(from, T.gagal)
  }
  return true
}

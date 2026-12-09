import { supabaseAdmin } from './supabaseAdmin'
import { appLink, fmtDays, fmtRange, notifyManagers, esc } from './telegram'
import { LEAVE_TYPE_LABELS, normalizeWorkWeek } from './leaveRules'
import { malaysiaToday, toLocalDateStr } from './dateUtils'
import { submitLeave, LEAVE_TYPES, ACTOR_COLUMNS, type ActorEmployee } from './leaveSubmit'
import { WA_TEMPLATES, waSendButtons, waSendFlow, waSendImage, waSendLinkButton, waSendList, waSendText } from './whatsapp'
import { createApplyLink } from './waApplyLink'
import { buildYearReport } from './reportData'
import { fmtNum, loadReportInputs, personCard, signedReportUrl } from './waReports'

// ─────────────────────────────────────────────────────────────────────────────
// 在 WhatsApp 里自助:员工请假、查余额、看记录、取消;负责人看待审批、今天/本周谁请假。
// 规则和网站完全一样:
//   · 请假走 lib/leaveSubmit.ts(同一套额度 / 重叠 / 日期检查)
//   · 撤回 / 申请取消 / 撤回取消 的条件,和数据库 RLS policy 一样
// 所有回复都是"对方先发消息",在 24 小时对话窗口内,不收费。
// ─────────────────────────────────────────────────────────────────────────────

export const APPLY_FLOW_NAME = process.env.WHATSAPP_APPLY_FLOW_NAME || 'leave_apply'

export type WaEmployee = ActorEmployee & { employee_no: number | null }

export async function findEmployeeByPhone(phone: string): Promise<WaEmployee | null> {
  const { data } = await supabaseAdmin
    .from('employees')
    .select(`${ACTOR_COLUMNS}, employee_no`)
    .eq('whatsapp_phone', phone)
    .maybeSingle()
  if (!data || data.is_active === false) return null
  return data as unknown as WaEmployee
}

const today = () => toLocalDateStr(malaysiaToday())
const typeName = (t: string) => (LEAVE_TYPE_LABELS[t] ?? t).replace(/\s*\(.*\)$/, '')

type AppRow = {
  id: string
  employee_id: string
  leave_type: string
  start_date: string
  end_date: string
  is_half_day: boolean
  half_day_period: string | null
  total_days: number
  status: string
  cancellation_status: string
  reason?: string | null
}
const APP_COLS = 'id, employee_id, leave_type, start_date, end_date, is_half_day, half_day_period, total_days, status, cancellation_status, reason'

export function appSummary(a: AppRow): string {
  return `${typeName(a.leave_type)}, ${fmtRange(a.start_date, a.end_date, a.is_half_day ? a.half_day_period : null)} (${fmtDays(a.total_days)})`
}

function statusLabel(a: AppRow): string {
  if (a.status === 'approved' && a.cancellation_status === 'requested') return '↩️ Cancellation requested'
  return (
    { pending: '⏳ Pending / Menunggu', approved: '✅ Approved / Lulus', rejected: '❌ Rejected / Ditolak', cancelled: '🚫 Cancelled / Dibatalkan' } as Record<string, string>
  )[a.status] ?? a.status
}

// ─── 主选单 ────────────────────────────────────────────────────────────────────
// 员工发任何看不懂的消息,都回这个选单,之后全程用点的。

export async function sendMenu(to: string, emp: WaEmployee | null) {
  if (!emp) {
    await waSendText(to, '🤖 E-Leave\nThis number is not registered in E-Leave. Please ask HR to add your WhatsApp number.\n\nNombor ini belum didaftarkan. Sila minta HR tambah nombor WhatsApp anda.')
    return
  }
  const isManager = emp.role === 'manager'
  const rows = [
    { id: 'm:apply', title: '📝 Apply leave', description: 'Mohon cuti · 请假' },
    { id: 'm:bal', title: '📊 My balance', description: 'Baki cuti saya · 我的余额' },
    { id: 'm:rec', title: '📋 My applications', description: 'Rekod saya · 我的记录' },
    { id: 'm:cancel', title: '❌ Cancel leave', description: 'Batal cuti · 取消请假' },
  ]
  if (isManager) {
    rows.push(
      { id: 'm:pending', title: '⏳ Waiting for me', description: 'Menunggu kelulusan · 待审批' },
      { id: 'm:today', title: '📅 On leave today', description: 'Bercuti hari ini · 今天谁请假' },
      { id: 'm:week', title: '🗓️ On leave this week', description: 'Minggu ini · 本周谁请假' },
      { id: 'm:allbal', title: '👥 All staff balance', description: 'Baki semua (gambar) · 全员余额' },
      { id: 'm:staff', title: '🔎 One staff member', description: 'Seorang pekerja · 查某个员工' },
      { id: 'm:report', title: '📄 Monthly report', description: 'Laporan Excel · 月报' }
    )
  }
  await waSendList(
    to,
    `🤖 *E-Leave*\nHi ${emp.full_name} 👋\n\nTap *Menu* and choose. / Tekan *Menu* dan pilih. / 点「Menu」选择。`,
    'Menu',
    rows
  )
}

// ─── 请假(WhatsApp Flow 表格) ───────────────────────────────────────────────

function annualLeftText(inputs: Awaited<ReturnType<typeof loadReportInputs>>, empId: string): string {
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === empId)
  if (!yr) return ''
  return `Annual leave left / Baki cuti tahunan: ${fmtNum(yr.alBalance)} day(s)\nMC left / Baki MC: ${fmtNum(Math.max(yr.mcEntitled - yr.mcTaken, 0))} day(s)`
}

/** 有完成 Meta 商家验证、Flow 已发布,才把 WHATSAPP_APPLY_FLOW 设成 on;否则用下面的对话式请假 */
const FLOW_ENABLED = process.env.WHATSAPP_APPLY_FLOW === 'on'

export async function sendApplyForm(to: string, emp: WaEmployee) {
  if (emp.employment_type !== 'full_time') {
    await waSendText(to, 'Part-time staff do not apply for leave in E-Leave. / Pekerja separuh masa tidak memohon cuti di sini.')
    return
  }
  const inputs = await loadReportInputs(malaysiaToday().getFullYear(), { includeManagers: true })
  const balance = annualLeftText(inputs, emp.id)

  if (!FLOW_ENABLED) {
    await clearSession(to)
    // 首选:发一个专属链接,打开是有日历的请假表格(不用登录)
    const url = await createApplyLink(emp.id)
    if (url) {
      const ok = await waSendLinkButton(
        to,
        ['📝 *Mohon cuti*', balance ? `\n${balance}` : '', '\nTekan butang di bawah untuk buka borang (ada kalendar). Pautan sah 30 minit.\nBorang boleh ditukar ke English / 中文 di bahagian atas.'].filter(Boolean).join('\n'),
        'Buka borang',
        url,
        'Mahu pilih di sini? Hantar "pilih"'
      )
      if (ok) return
    }
    return sendApplyChatStart(to, emp)
  }

  const ok = await waSendFlow(to, {
    flowName: APPLY_FLOW_NAME,
    body: `📝 Apply for leave / Mohon cuti\n\n${balance || 'Fill in the form below. / Isi borang di bawah.'}\n\nTap the button to open the form. / Tekan butang untuk buka borang.`,
    cta: 'Apply / Mohon cuti',
    screen: 'APPLY',
    data: { balance_text: balance || ' ', min_date: today() },
    token: `apply:${emp.id}`,
  })
  if (!ok) await waSendText(to, '⚠️ Could not open the form right now. Please try again in a moment.')
}

/** 备用:在 WhatsApp 里用选单一步步选日期(员工发「pilih」,或链接发不出去时) */
export async function sendApplyChatStart(to: string, emp: WaEmployee) {
  if (emp.employment_type !== 'full_time') {
    await waSendText(to, 'Part-time staff do not apply for leave in E-Leave. / Pekerja separuh masa tidak memohon cuti di sini.')
    return
  }
  await clearSession(to)
  const inputs = await loadReportInputs(malaysiaToday().getFullYear(), { includeManagers: true })
  const balance = annualLeftText(inputs, emp.id)
  const days = await upcomingWorkDays(today(), 9)
  await waSendList(
    to,
    ['📝 *Apply for leave / Mohon cuti*', balance ? `\n${balance}` : '', '\n*Step 1:* first day of leave? / Hari pertama cuti?'].filter(Boolean).join('\n'),
    'Choose date',
    [
      ...days.map((d, i) => ({ id: `as:${d.iso}`, title: d.label, description: i === 0 && d.iso === today() ? 'Today / Hari ini' : d.note })),
      { id: 'ap:other', title: '✏️ Other date', description: 'Tarikh lain (taip) · 其他日期' },
    ]
  )
}

// ─── 对话式请假(不用 Flow):日期 → 假期类型 → 全天/半天 → 确认 ───────────────
// 每一步的选择都放在按钮 / 选单的 id 里带到下一步,所以不需要另外存"进行到哪一步"。
// 最后送出时一样走 submitLeave,所有检查都会再做一次。

const DATE_ISO = /^\d{4}-\d{2}-\d{2}$/
const enc = (s: string) => Buffer.from(s, 'utf8').toString('base64url')
const dec = (s: string) => { try { return Buffer.from(s, 'base64url').toString('utf8') } catch { return '' } }

/** 「22/12」「22-12-2026」「2026-12-22」「today / hari ini / 今天」「esok / tomorrow / 明天」→ YYYY-MM-DD */
function parseOneDate(raw: string): string | null {
  const s = raw.trim().toLowerCase()
  const now = malaysiaToday()
  if (/^(today|hari ini|harini|今天)$/.test(s)) return toLocalDateStr(now)
  if (/^(tomorrow|esok|besok|明天)$/.test(s)) { const d = new Date(now); d.setDate(d.getDate() + 1); return toLocalDateStr(d) }
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
  let y: number, mo: number, d: number
  if (m) { y = +m[1]; mo = +m[2]; d = +m[3] } else {
    m = /^(\d{1,2})[\/.-](\d{1,2})(?:[\/.-](\d{2,4}))?$/.exec(s)
    if (!m) return null
    d = +m[1]; mo = +m[2]
    if (m[3]) { y = +m[3]; if (y < 100) y += 2000 } else {
      y = now.getFullYear()
      // 例如十二月时写「5/1」,指的是明年一月
      const guess = new Date(y, mo - 1, d)
      if (guess.getTime() < now.getTime() - 60 * 86400000) y += 1
    }
  }
  const dt = new Date(y, mo - 1, d)
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null
  return toLocalDateStr(dt)
}

/** 「22/12」「22/12-24/12」「22/12 to 24/12」「hari ini」+ 后面的文字当原因 */
export function parseApplyText(rest: string): { start: string; end: string; reason: string } | null {
  const s = rest
    .trim()
    .replace(/\bhari ini\b/gi, 'today')
    .replace(/\s*(?:~|–|至|到|\bto\b|\bhingga\b|\bsampai\b|\s-\s)\s*/gi, '~')
  const sp = s.search(/\s/)
  const spec = sp === -1 ? s : s.slice(0, sp)
  let reason = sp === -1 ? '' : s.slice(sp + 1).trim()

  let start: string | null = null
  let end: string | null = null
  if (spec.includes('~')) {
    const [x, y] = spec.split('~')
    start = parseOneDate(x)
    end = parseOneDate(y || '')
  } else {
    start = end = parseOneDate(spec)
    if (!start) {
      // 「22/12-24/12」:试每一个「-」当分隔
      for (let i = spec.indexOf('-'); i !== -1; i = spec.indexOf('-', i + 1)) {
        const x = parseOneDate(spec.slice(0, i))
        const y = parseOneDate(spec.slice(i + 1))
        if (x && y) { start = x; end = y; break }
      }
    }
  }
  if (!start || !end) return null
  if (end < start) [start, end] = [end, start]
  // 原因会放进按钮 id(WhatsApp 限制 200 字元),所以最多 90 bytes
  reason = reason.replace(/~/g, ' - ').slice(0, 60)
  while (Buffer.byteLength(reason, 'utf8') > 90) reason = reason.slice(0, -1)
  return { start, end, reason }
}

// ─── 日期选单 ──────────────────────────────────────────────────────────────────

const DOW_S = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const MON_S = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/** 从 from 开始(含),接下来 n 个上班日;公假也列出来但标注 */
async function upcomingWorkDays(from: string, n: number): Promise<{ iso: string; label: string; note?: string }[]> {
  const [{ data: wwRow }, { data: hol }] = await Promise.all([
    supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle(),
    supabaseAdmin.from('public_holidays').select('holiday_date, name').eq('is_enabled', true).gte('holiday_date', from),
  ])
  const ww = normalizeWorkWeek(wwRow?.value)
  const holidays = new Map((hol || []).map((h: { holiday_date: string; name?: string }) => [h.holiday_date, h.name || 'Public holiday']))
  const out: { iso: string; label: string; note?: string }[] = []
  const d = new Date(`${from}T00:00:00`)
  for (let guard = 0; out.length < n && guard < 60; guard++) {
    if ((ww[d.getDay()] ?? 0) > 0) {
      const iso = toLocalDateStr(d)
      const half = ww[d.getDay()] === 0.5 ? 'Half working day' : undefined
      out.push({ iso, label: `${DOW_S[d.getDay()]} ${d.getDate()} ${MON_S[d.getMonth()]}`, note: holidays.has(iso) ? `🎉 ${String(holidays.get(iso)).slice(0, 60)}` : half })
    }
    d.setDate(d.getDate() + 1)
  }
  return out
}

/** 第 2 步:最后一天(从开始日起 8 个上班日 + 其他) */
export async function askEndDate(to: string, start: string) {
  await clearSession(to)
  if (start < today()) {
    await waSendText(to, '❌ You cannot apply for a date in the past. / Tidak boleh mohon untuk tarikh lepas.')
    return
  }
  const days = await upcomingWorkDays(start, 9)
  await waSendList(
    to,
    `📅 From / Dari: *${fmtRange(start, start)}*\n\n*Step 2:* last day of leave? / Hari terakhir cuti?`,
    'Choose date',
    [
      ...days.map((d, i) => ({ id: `ae:${start}:${d.iso}`, title: d.label, description: i === 0 ? 'Only 1 day / 1 hari sahaja' : `${i + 1} working days / hari bekerja` })),
      { id: `ao:${start}`, title: '✏️ Other date', description: 'Tarikh lain (taip) · 其他日期' },
    ]
  )
}

// ─── 对话进度(whatsapp_sessions) ─────────────────────────────────────────────

const SESSION_MINUTES = 30
type SessionKind = 'apply_reason' | 'apply_date'

async function setSession(wa: string, kind: SessionKind, data: Record<string, unknown>) {
  await supabaseAdmin.from('whatsapp_sessions').upsert({ wa_id: wa, kind, data, created_at: new Date().toISOString() })
}
export async function clearSession(wa: string) {
  await supabaseAdmin.from('whatsapp_sessions').delete().eq('wa_id', wa)
}

/** 「其他日期」→ 请对方打字 */
export async function askTypedDate(to: string, start?: string) {
  await setSession(to, 'apply_date', start ? { start } : {})
  await waSendText(
    to,
    start
      ? `📅 From ${fmtRange(start, start)}.\nType the *last day*, e.g. *31/12*\nTaip hari terakhir, cth. *31/12*`
      : 'Type the date(s) / Taip tarikh:\n• *22/12* → one day / satu hari\n• *22/12-24/12* → several days / beberapa hari'
  )
}

/** 如果这个人正在「打原因」或「打日期」,处理这条文字。有处理就回 true。 */
export async function handleSessionText(to: string, emp: WaEmployee, text: string): Promise<boolean> {
  const { data: sess } = await supabaseAdmin.from('whatsapp_sessions').select('kind, data, created_at').eq('wa_id', to).maybeSingle()
  if (!sess) return false
  await clearSession(to)
  if (Date.now() - new Date(sess.created_at).getTime() > SESSION_MINUTES * 60_000) return false
  const d = (sess.data || {}) as Record<string, string>

  if (sess.kind === 'apply_reason') {
    let reason = text.trim().slice(0, 60)
    while (Buffer.byteLength(reason, 'utf8') > 90) reason = reason.slice(0, -1)
    await askConfirm(to, emp, d.start, d.end, d.type, d.dur, reason)
    return true
  }
  if (sess.kind === 'apply_date') {
    const parsed = d.start ? parseApplyText(`${d.start}-${text.trim()}`) ?? parseApplyText(text) : parseApplyText(text)
    if (!parsed) {
      await setSession(to, 'apply_date', d)
      await waSendText(to, "⚠️ I couldn't read the date. Example: *22/12* or *22/12-24/12*.\nTarikh tidak difahami. Cth: *22/12*.")
      return true
    }
    await askLeaveType(to, parsed.start, parsed.end, parsed.reason)
    return true
  }
  return false
}

/** 选完类型(和半天)后:要不要写原因? */
export async function askReasonStep(to: string, start: string, end: string, type: string, dur: string) {
  const half = dur === 'am' || dur === 'pm' ? ` (${dur.toUpperCase()})` : ''
  await waSendButtons(to, `${typeName(type)} · ${fmtRange(start, end)}${half}\n\nAdd a reason? / Tambah sebab?`, [
    { id: `apr:${start}:${end}:${type}:${dur}:`, title: 'No / Tidak' },
    { id: `apw:${start}:${end}:${type}:${dur}`, title: 'Yes, write / Tulis' },
  ])
}

export async function startReasonTyping(to: string, start: string, end: string, type: string, dur: string) {
  await setSession(to, 'apply_reason', { start, end, type, dur })
  await waSendText(to, '✏️ Type your reason and send. / Taip sebab dan hantar.')
}

const TYPE_ROWS = [
  { id: 'annual', title: 'Annual / Tahunan' },
  { id: 'medical', title: 'MC / Cuti Sakit' },
  { id: 'unpaid', title: 'Unpaid / Tanpa Gaji' },
  { id: 'maternity', title: 'Maternity / Bersalin' },
  { id: 'paternity', title: 'Paternity / Paterniti' },
]

/** 第 2 步:选假期类型 */
export async function askLeaveType(to: string, start: string, end: string, reason: string) {
  if (start < today()) {
    await waSendText(to, '❌ You cannot apply for a date in the past. / Tidak boleh mohon untuk tarikh lepas.')
    return
  }
  await waSendList(
    to,
    `📅 ${fmtRange(start, end)}${reason ? `\nReason / Sebab: ${reason}` : ''}\n\nWhich type of leave? / Jenis cuti?`,
    'Choose / Pilih',
    TYPE_ROWS.map((r) => ({ id: `apt:${start}:${end}:${r.id}:${enc(reason)}`, title: r.title }))
  )
}

/** 第 3 步:一天的话问全天 / 半天;好几天就直接确认 */
export async function askDuration(to: string, emp: WaEmployee, start: string, end: string, type: string, reason: string) {
  if (start !== end) return reason ? askConfirm(to, emp, start, end, type, 'full', reason) : askReasonStep(to, start, end, type, 'full')
  const r = enc(reason)
  await waSendButtons(to, `${typeName(type)} · ${fmtRange(start, end)}\n\nFull day or half day? / Hari penuh atau separuh?`, [
    { id: `apd:${start}:${end}:${type}:full:${r}`, title: 'Full day / Penuh' },
    { id: `apd:${start}:${end}:${type}:am:${r}`, title: 'Half AM / Pagi' },
    { id: `apd:${start}:${end}:${type}:pm:${r}`, title: 'Half PM / Petang' },
  ])
}

/** 第 4 步:确认 */
export async function askConfirm(to: string, emp: WaEmployee, start: string, end: string, type: string, dur: string, reason: string) {
  const half = dur === 'am' || dur === 'pm' ? ` (${dur.toUpperCase()})` : ''
  await waSendButtons(
    to,
    `Please confirm / Sila sahkan:\n\n👤 ${emp.full_name}\n📝 ${typeName(type)}\n📅 ${fmtRange(start, end)}${half}${reason ? `\n💬 ${reason}` : ''}`,
    [
      { id: `apok:${start}:${end}:${type}:${dur}:${enc(reason)}`, title: 'Submit / Hantar' },
      { id: 'ec:no', title: 'Cancel / Batal' },
    ]
  )
}

export const APPLY_START_RE = /^ap:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(.*)$/
export const APPLY_TYPE_RE = /^apt:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(annual|medical|unpaid|maternity|paternity):(.*)$/
export const APPLY_DUR_RE = /^apd:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(annual|medical|unpaid|maternity|paternity):(full|am|pm):(.*)$/
export const APPLY_REASON_NO_RE = /^apr:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(annual|medical|unpaid|maternity|paternity):(full|am|pm):$/
export const APPLY_REASON_YES_RE = /^apw:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(annual|medical|unpaid|maternity|paternity):(full|am|pm)$/
export const APPLY_STARTDATE_RE = /^as:(\d{4}-\d{2}-\d{2})$/
export const APPLY_ENDDATE_RE = /^ae:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2})$/
export const APPLY_OTHEREND_RE = /^ao:(\d{4}-\d{2}-\d{2})$/
export const APPLY_OK_RE = /^apok:(\d{4}-\d{2}-\d{2}):(\d{4}-\d{2}-\d{2}):(annual|medical|unpaid|maternity|paternity):(full|am|pm):(.*)$/
export { dec as decodeReason }

/** 最后一步:送出(走 submitLeave,所有检查再做一次) */
export async function submitFromChat(to: string, emp: WaEmployee, start: string, end: string, type: string, dur: string, reason: string) {
  if (!DATE_ISO.test(start) || !DATE_ISO.test(end)) return
  const isHalfDay = dur === 'am' || dur === 'pm'
  await submitAndReply(to, emp, { leave_type: type, start_date: start, end_date: isHalfDay ? start : end, is_half_day: isHalfDay, half_day_period: isHalfDay ? dur : null, reason })
}

async function submitAndReply(to: string, emp: WaEmployee, body: Record<string, unknown>) {
  if (emp.employment_type !== 'full_time') {
    await waSendText(to, 'Part-time staff do not apply for leave in E-Leave.')
    return
  }
  const result = await submitLeave(emp, body)
  if (result.status !== 200) {
    await waSendText(to, `❌ Not submitted / Tidak dihantar:\n${result.body?.error ?? 'Please try again.'}\n\nSend *cuti* to try again.`)
    return
  }
  const app = result.body.application as AppRow
  await waSendText(
    to,
    `✅ Submitted / Dihantar\n${appSummary(app)}${app.reason ? `\nReason: ${app.reason}` : ''}\n\nWaiting for your manager. You will get a WhatsApp when it is decided.\nMenunggu kelulusan. Anda akan dimaklumkan melalui WhatsApp.`
  )
}

/** 员工按了表格的「Submit」→ 收到 nfm_reply */
export async function handleApplySubmit(to: string, emp: WaEmployee, responseJson: string) {
  let r: Record<string, unknown> = {}
  try {
    r = JSON.parse(responseJson || '{}')
  } catch {
    /* 下面会当成缺资料处理 */
  }
  const leaveType = String(r.leave_type ?? '')
  const startDate = String(r.start_date ?? '').slice(0, 10)
  const endRaw = String(r.end_date ?? '').slice(0, 10)
  const duration = String(r.duration ?? 'full')
  const reason = String(r.reason ?? '').trim().slice(0, 200)
  const isHalfDay = duration === 'am' || duration === 'pm'

  if (!LEAVE_TYPES.includes(leaveType) || !/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    await waSendText(to, '⚠️ The form was incomplete. Send *cuti* to try again. / Borang tidak lengkap. Hantar *cuti* untuk cuba lagi.')
    return
  }
  const endDate = isHalfDay || !/^\d{4}-\d{2}-\d{2}$/.test(endRaw) ? startDate : endRaw
  await submitAndReply(to, emp, {
    leave_type: leaveType,
    start_date: startDate,
    end_date: endDate,
    is_half_day: isHalfDay,
    half_day_period: isHalfDay ? duration : null,
    reason,
  })
}

// ─── 余额 / 记录(自己的) ─────────────────────────────────────────────────────

export async function sendMyBalance(to: string, emp: WaEmployee) {
  const year = malaysiaToday().getFullYear()
  const inputs = await loadReportInputs(year, { includeManagers: true })
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === emp.id)
  if (!yr) {
    await waSendText(to, 'No leave balance for your account (part-time). / Tiada baki cuti untuk akaun anda.')
    return
  }
  // 首选:图片(和负责人看到的单人详情同一张),下面带按钮;失败才发文字
  const card = personCard(inputs, emp.id)
  if (card?.al) {
    const ok = await waSendButtons(
      to,
      `📊 Baki cuti tahunan / Annual leave left: *${fmtNum(card.al.balance)} hari*\n🏥 MC baki / left: ${fmtNum(Math.max((card.mc?.entitled ?? 0) - (card.mc?.taken ?? 0), 0))} hari`,
      [{ id: 'm:apply', title: 'Mohon cuti / Apply' }, { id: 'm:rec', title: 'Rekod / Records' }],
      undefined,
      signedReportUrl('person', { id: emp.id, year: String(year) })
    )
    if (ok) return
  }
  const lines = [
    `📊 *My leave ${year} / Baki cuti saya*`,
    '',
    '*Annual / Tahunan*',
    `Entitled / Layak: ${fmtNum(yr.alEntitled)}${yr.bf ? `  + B/F ${fmtNum(yr.bf)}` : ''}`,
    `Taken / Diambil: ${fmtNum(yr.alApproved)}${yr.alPending > 0 ? `  (+${fmtNum(yr.alPending)} pending)` : ''}`,
    `*Left / Baki: ${fmtNum(yr.alBalance)} day(s)*`,
    '',
    `🏥 MC: ${fmtNum(yr.mcTaken)} used / ${fmtNum(yr.mcEntitled)}  → left ${fmtNum(Math.max(yr.mcEntitled - yr.mcTaken, 0))}`,
  ]
  if (yr.unpaid > 0) lines.push(`💸 Unpaid / Tanpa gaji: ${fmtNum(yr.unpaid)}`)
  await waSendButtons(to, lines.join('\n'), [{ id: 'm:apply', title: 'Apply / Mohon cuti' }, { id: 'm:rec', title: 'Records / Rekod' }])
}

export async function sendMyRecords(to: string, emp: WaEmployee) {
  const { data } = await supabaseAdmin
    .from('leave_applications')
    .select(APP_COLS)
    .eq('employee_id', emp.id)
    .order('start_date', { ascending: false })
    .limit(10)
  const apps = (data || []) as AppRow[]
  if (apps.length === 0) {
    await waSendText(to, 'You have no leave applications yet. Send *cuti* to apply. / Tiada permohonan lagi.')
    return
  }
  const canCancelAny = apps.some((a) => cancelOption(a) !== null)
  const imgButtons = canCancelAny
    ? [{ id: 'm:cancel', title: 'Batal / Cancel' }, { id: 'm:apply', title: 'Mohon cuti / Apply' }]
    : [{ id: 'm:apply', title: 'Mohon cuti / Apply' }, { id: 'm:bal', title: 'Baki / Balance' }]
  const okImg = await waSendButtons(
    to,
    canCancelAny ? '📋 Rekod cuti anda. Mahu batal permohonan? / Your records. Need to cancel one?' : '📋 Rekod cuti anda / Your leave records',
    imgButtons,
    undefined,
    signedReportUrl('records', { id: emp.id })
  )
  if (okImg) return
  const lines = ['📋 *My applications / Permohonan saya* (latest 10)', '']
  for (const a of apps) lines.push(`• ${appSummary(a)}\n   ${statusLabel(a)}`)
  const canCancel = apps.some((a) => cancelOption(a) !== null)
  if (canCancel) {
    await waSendButtons(to, lines.join('\n'), [{ id: 'm:cancel', title: 'Cancel / Batal' }, { id: 'm:apply', title: 'Apply / Mohon cuti' }])
  } else {
    await waSendText(to, lines.join('\n'))
  }
}

// ─── 撤回 / 申请取消 / 撤回取消 ───────────────────────────────────────────────

type CancelKind = 'wd' | 'rq' | 'wc'

/** 这笔申请员工现在能做哪一种取消(和 RLS policy、网站按钮的条件一样) */
function cancelOption(a: AppRow): CancelKind | null {
  if (a.status === 'pending') return 'wd'
  if (a.status === 'approved' && a.cancellation_status === 'none' && a.start_date > today()) return 'rq'
  if (a.status === 'approved' && a.cancellation_status === 'requested') return 'wc'
  return null
}

const CANCEL_TEXT: Record<CancelKind, { list: string; ask: string }> = {
  wd: { list: 'Pending · withdraw / tarik balik', ask: 'Withdraw this request? / Tarik balik permohonan ini?' },
  rq: { list: 'Approved · ask to cancel / minta batal', ask: 'Ask your manager to cancel this approved leave? / Minta pengurus batalkan cuti ini?' },
  wc: { list: 'Undo cancel request / batal permintaan', ask: 'Keep this leave (undo your cancel request)? / Kekalkan cuti ini?' },
}

export async function sendCancelChoices(to: string, emp: WaEmployee) {
  const { data } = await supabaseAdmin
    .from('leave_applications')
    .select(APP_COLS)
    .eq('employee_id', emp.id)
    .in('status', ['pending', 'approved'])
    .gte('end_date', today())
    .order('start_date', { ascending: true })
    .limit(20)
  const rows = ((data || []) as AppRow[]).map((a) => ({ a, k: cancelOption(a) })).filter((x) => x.k !== null) as { a: AppRow; k: CancelKind }[]
  if (rows.length === 0) {
    await waSendText(to, 'Nothing to cancel. Leave that has already started can only be changed by your manager.\nTiada cuti untuk dibatalkan.')
    return
  }
  await waSendList(
    to,
    'Which leave? / Cuti yang mana?',
    'Choose / Pilih',
    rows.slice(0, 10).map(({ a, k }) => ({
      id: `emp:${k}:${a.id}`,
      title: `${fmtRange(a.start_date, a.end_date)}`.slice(0, 24),
      description: `${typeName(a.leave_type)} · ${CANCEL_TEXT[k].list}`,
    }))
  )
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
export const EMP_LIST_RE = new RegExp(`^emp:(wd|rq|wc):(${UUID})$`)
export const EMP_CONFIRM_RE = new RegExp(`^ec:(wd|rq|wc):(${UUID})$`)

/** 员工从选单点了一笔 → 先问「确定吗?」 */
export async function askCancelConfirm(to: string, emp: WaEmployee, kind: CancelKind, id: string) {
  const { data: a } = await supabaseAdmin.from('leave_applications').select(APP_COLS).eq('id', id).maybeSingle()
  if (!a || a.employee_id !== emp.id || cancelOption(a as AppRow) !== kind) {
    await waSendText(to, 'ℹ️ This leave can no longer be changed this way. Send *rekod* to see the latest status.')
    return
  }
  await waSendButtons(to, `${CANCEL_TEXT[kind].ask}\n\n${appSummary(a as AppRow)}`, [
    { id: `ec:${kind}:${id}`, title: 'Yes / Ya' },
    { id: 'ec:no', title: 'No / Tidak' },
  ])
}

/** 员工按了「Yes」→ 真的执行(条件再检查一次,和 RLS policy 一样) */
export async function doCancel(to: string, emp: WaEmployee, kind: CancelKind, id: string) {
  const base = supabaseAdmin.from('leave_applications')
  let updated: AppRow | null = null
  if (kind === 'wd') {
    const { data } = await base.update({ status: 'cancelled' }).eq('id', id).eq('employee_id', emp.id).eq('status', 'pending').select(APP_COLS).maybeSingle()
    updated = data as AppRow | null
  } else if (kind === 'rq') {
    const { data } = await base
      .update({ cancellation_status: 'requested', cancellation_requested_at: new Date().toISOString(), cancellation_decision_reason: null })
      .eq('id', id).eq('employee_id', emp.id).eq('status', 'approved').eq('cancellation_status', 'none').gt('start_date', today())
      .select(APP_COLS).maybeSingle()
    updated = data as AppRow | null
  } else {
    const { data } = await base
      .update({ cancellation_status: 'none' })
      .eq('id', id).eq('employee_id', emp.id).eq('status', 'approved').eq('cancellation_status', 'requested')
      .select(APP_COLS).maybeSingle()
    updated = data as AppRow | null
  }
  if (!updated) {
    await waSendText(to, 'ℹ️ Nothing was changed — the status has already changed. Send *rekod* to check.')
    return
  }
  if (kind === 'wd') {
    await waSendText(to, `✅ Withdrawn / Ditarik balik\n${appSummary(updated)}`)
  } else if (kind === 'wc') {
    await waSendText(to, `✅ Your leave stays approved / Cuti anda kekal\n${appSummary(updated)}`)
  } else {
    await notifyCancellationRequested(emp, updated)
    await waSendText(to, `✅ Cancel request sent to your manager / Permintaan batal dihantar\n${appSummary(updated)}\n\nYou will get a WhatsApp when it is decided.`)
  }
}

/** 和 /api/notifications/cancellation-requested 一样:通知负责人(同一次只通知一次) */
async function notifyCancellationRequested(emp: WaEmployee, app: AppRow) {
  await supabaseAdmin.from('leave_applications').update({ cancellation_notified_at: new Date().toISOString() }).eq('id', app.id)
  const link = appLink(`/approve/${app.id}`)
  const when = `${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
  await notifyManagers(
    [
      '↩️ <b>Cancellation request</b>',
      `${esc(emp.full_name)} wants to cancel approved leave:`,
      `${esc(LEAVE_TYPE_LABELS[app.leave_type] ?? app.leave_type)} · ${when}`,
      link ? `\nReview: ${link}` : '',
    ].join('\n'),
    emp.id,
    {
      applicationId: app.id,
      buttons: [
        { text: '✅ Confirm cancel', callback_data: `cc:${app.id}` },
        { text: '❌ Decline', callback_data: `cd:${app.id}` },
      ],
    },
    {
      template: WA_TEMPLATES.cancelRequest,
      params: [emp.full_name, `${LEAVE_TYPE_LABELS[app.leave_type] ?? app.leave_type}, ${when}`, link ?? '-'],
      buttonPayloads: [`cc:${app.id}`, `cd:${app.id}`],
    }
  )
}

// ─── 负责人:待审批、今天 / 本周 ─────────────────────────────────────────────

async function namesFor(ids: string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map()
  const { data } = await supabaseAdmin.from('employees').select('id, full_name').in('id', ids)
  return new Map((data || []).map((e: { id: string; full_name: string }) => [e.id, e.full_name]))
}

export async function sendPending(to: string, manager: WaEmployee) {
  const [p, c] = await Promise.all([
    supabaseAdmin.from('leave_applications').select(APP_COLS).eq('status', 'pending').order('start_date', { ascending: true }).limit(30),
    supabaseAdmin.from('leave_applications').select(APP_COLS).eq('status', 'approved').eq('cancellation_status', 'requested').order('start_date', { ascending: true }).limit(30),
  ])
  const pending = ((p.data || []) as AppRow[]).filter((a) => a.employee_id !== manager.id)
  const cancels = ((c.data || []) as AppRow[]).filter((a) => a.employee_id !== manager.id)
  const total = pending.length + cancels.length
  if (total === 0) {
    await waSendText(to, '✅ Nothing waiting for you. / Tiada permohonan menunggu.')
    return
  }
  const names = await namesFor([...pending, ...cancels].map((a) => a.employee_id))
  const MAX = 8
  await waSendText(to, `⏳ ${total} waiting / menunggu${total > MAX ? ` — showing the first ${MAX}` : ''}:`)
  let shown = 0
  for (const a of pending) {
    if (shown++ >= MAX) break
    await waSendButtons(
      to,
      `🆕 *${names.get(a.employee_id) ?? 'Staff'}*\n${appSummary(a)}${a.reason ? `\nReason: ${a.reason}` : ''}`,
      [{ id: `a:${a.id}`, title: 'Approve' }, { id: `r:${a.id}`, title: 'Reject' }]
    )
  }
  for (const a of cancels) {
    if (shown++ >= MAX) break
    await waSendButtons(
      to,
      `↩️ *${names.get(a.employee_id) ?? 'Staff'}* wants to cancel:\n${appSummary(a)}`,
      [{ id: `cc:${a.id}`, title: 'Confirm cancel' }, { id: `cd:${a.id}`, title: 'Decline' }]
    )
  }
}

const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']

export async function sendWhoIsOff(to: string, range: 'today' | 'week') {
  const now = malaysiaToday()
  const start = new Date(now)
  const end = new Date(now)
  if (range === 'week') {
    // 本周一 ~ 本周日
    const dow = (now.getDay() + 6) % 7
    start.setDate(now.getDate() - dow)
    end.setDate(start.getDate() + 6)
  }
  const s = toLocalDateStr(start)
  const e = toLocalDateStr(end)
  // 本周:发周历图片;失败才退回文字
  if (range === 'week') {
    const ok = await waSendImage(to, signedReportUrl('week', { start: s }), `📅 Bercuti minggu ini / On leave this week (${fmtRange(s, e)})`)
    if (ok) return
  }
  const { data } = await supabaseAdmin
    .from('leave_applications')
    .select(APP_COLS)
    .in('status', ['approved', 'pending'])
    .lte('start_date', e)
    .gte('end_date', s)
    .order('start_date', { ascending: true })
  const apps = (data || []) as AppRow[]
  const title = range === 'today' ? `📅 On leave today / Bercuti hari ini (${fmtRange(s, s)})` : `📅 On leave this week / Bercuti minggu ini (${fmtRange(s, e)})`
  if (apps.length === 0) {
    await waSendText(to, `${title}\n\nNobody. / Tiada.`)
    return
  }
  const names = await namesFor(apps.map((a) => a.employee_id))
  const lines = [title, '']
  if (range === 'today') {
    for (const a of apps) lines.push(`• ${names.get(a.employee_id) ?? 'Staff'} — ${appSummary(a)}${a.status === 'pending' ? ' ⏳' : ''}`)
  } else {
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const iso = toLocalDateStr(d)
      const todays = apps.filter((a) => a.start_date <= iso && a.end_date >= iso)
      if (todays.length === 0) continue
      lines.push(`*${DOW[d.getDay()]} ${fmtRange(iso, iso)}*`)
      for (const a of todays) {
        const half = a.is_half_day && a.half_day_period ? ` (${a.half_day_period.toUpperCase()})` : ''
        lines.push(`• ${names.get(a.employee_id) ?? 'Staff'} — ${typeName(a.leave_type)}${half}${a.status === 'pending' ? ' ⏳' : ''}`)
      }
      lines.push('')
    }
  }
  lines.push('⏳ = pending / menunggu')
  await waSendText(to, lines.join('\n').trim())
}

// ─── 负责人:选员工(分页)、选月报月份 ────────────────────────────────────────

export const STAFF_PAGE_RE = /^staff:p:(\d+)$/
const PAGE_SIZE = 9

export async function sendStaffPicker(to: string, page = 0) {
  const { data } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, employee_no, employment_type')
    .eq('is_active', true)
    .eq('employment_type', 'full_time')
    .order('full_name', { ascending: true })
  const all = (data || []) as { id: string; full_name: string; employee_no: number | null }[]
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE))
  const p = Math.min(Math.max(page, 0), pages - 1)
  const slice = all.slice(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE)
  const rows = slice.map((e) => ({ id: `bal:${e.id}`, title: e.full_name.slice(0, 24), description: e.employee_no ? `#${e.employee_no}` : undefined }))
  if (p + 1 < pages) rows.push({ id: `staff:p:${p + 1}`, title: 'Next ▶ / Seterusnya', description: `Page ${p + 2} of ${pages}` })
  else if (p > 0) rows.push({ id: 'staff:p:0', title: '◀ Back to start', description: 'Kembali ke awal' })
  await waSendList(to, `🔎 Choose a staff member / Pilih pekerja (page ${p + 1}/${pages})`, 'Choose staff', rows)
}

export const REPORT_RE = /^rep:(\d{4})-(\d{2})$/

export async function sendReportChoice(to: string) {
  const now = malaysiaToday()
  const y = now.getFullYear()
  const m = now.getMonth() + 1
  const prevY = m === 1 ? y - 1 : y
  const prevM = m === 1 ? 12 : m - 1
  const pad = (n: number) => String(n).padStart(2, '0')
  await waSendButtons(to, '📄 Which month? / Bulan mana?\n\n(For another month, type e.g. *laporan 3*)', [
    { id: `rep:${y}-${pad(m)}`, title: `This month ${MON_S[m - 1]}` },
    { id: `rep:${prevY}-${pad(prevM)}`, title: `Last month ${MON_S[prevM - 1]}` },
  ])
}

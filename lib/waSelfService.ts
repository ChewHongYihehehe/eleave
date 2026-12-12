import { supabaseAdmin } from './supabaseAdmin'
import { appLink, fmtDays, fmtRange, notifyManagers, esc } from './notify'
import { malaysiaToday, toLocalDateStr } from './dateUtils'
import { ACTOR_COLUMNS, type ActorEmployee } from './leaveSubmit'
import { WA_TEMPLATES, waSendButtons, waSendImage, waSendLinkButton, waSendList, waSendText } from './whatsapp'
import { createApplyLink } from './waApplyLink'
import { buildYearReport } from './reportData'
import { fmtNum, loadReportInputs, personCard, signedReportUrl } from './waReports'
import { BULAN, HARI, STATUS, T, jenis } from './waText'

// ─────────────────────────────────────────────────────────────────────────────
// 在 WhatsApp 里自助。全部用马来文。
//   · 员工:请假(只用网页表格链接)、余额、记录、取消、补交 MC
//   · 负责人:待审批放在主选单;其他(本周、余额、月报、今天)收在「Menu pengurus」
//   · 老板账号(is_owner):多一个「Tetapan」(员工管理等,见 lib/waAdmin.ts)
// 规则和网站一样:撤回 / 申请取消 / 撤回取消 的条件,和数据库 RLS policy 一样。
// 所有回复都是"对方先发消息",在 24 小时对话窗口内,不收费。
// ─────────────────────────────────────────────────────────────────────────────

export type WaEmployee = ActorEmployee & { employee_no: number | null; is_owner: boolean | null; nickname?: string | null }

export async function findEmployeeByPhone(phone: string): Promise<WaEmployee | null> {
  const { data } = await supabaseAdmin
    .from('employees')
    .select(`${ACTOR_COLUMNS}, employee_no, is_owner, nickname`)
    .eq('whatsapp_phone', phone)
    .maybeSingle()
  if (!data || data.is_active === false) return null
  return data as unknown as WaEmployee
}

const today = () => toLocalDateStr(malaysiaToday())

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
  return `${jenis(a.leave_type)}, ${fmtRange(a.start_date, a.end_date, a.is_half_day ? a.half_day_period : null)} (${fmtDays(a.total_days)})`
}

function statusLabel(a: AppRow): string {
  if (a.status === 'approved' && a.cancellation_status === 'requested') return STATUS.cancel_req
  return STATUS[a.status] ?? a.status
}

// ─── 选单 ──────────────────────────────────────────────────────────────────────

async function waitingCount(excludeId: string): Promise<number> {
  const [p, c] = await Promise.all([
    supabaseAdmin.from('leave_applications').select('id', { count: 'exact', head: true }).eq('status', 'pending').neq('employee_id', excludeId),
    supabaseAdmin.from('leave_applications').select('id', { count: 'exact', head: true }).eq('status', 'approved').eq('cancellation_status', 'requested').neq('employee_id', excludeId),
  ])
  return (p.count ?? 0) + (c.count ?? 0)
}

export async function sendMenu(to: string, emp: WaEmployee | null) {
  if (!emp) {
    await waSendText(to, '🤖 E-Leave\nNombor ini belum didaftarkan. Sila minta HR tambah nombor WhatsApp anda.')
    return
  }
  const rows: { id: string; title: string; description?: string }[] = [
    { id: 'm:apply', title: '📝 Mohon cuti', description: 'Isi borang untuk memohon cuti' },
    { id: 'm:bal', title: '📊 Baki cuti saya', description: 'Lihat baki cuti tahunan dan MC anda' },
    { id: 'm:rec', title: '📋 Rekod saya', description: 'Lihat cuti yang dimohon dan statusnya' },
    { id: 'm:mc', title: '📎 Hantar MC', description: 'Hantar gambar MC untuk cuti sakit' },
  ]
  if (emp.role === 'manager') {
    const n = await waitingCount(emp.id)
    rows.push(
      { id: 'm:pending', title: '⏳ Menunggu kelulusan', description: n > 0 ? `${n} permohonan menunggu` : 'Tiada yang menunggu' },
      { id: 'm:recmc', title: '🏥 Rekod MC pekerja', description: 'Rekod cuti sakit untuk pekerja' },
      { id: 'm:mgr', title: '👔 Menu pengurus', description: 'Minggu ini, baki pekerja, laporan' }
    )
  }
  if (emp.is_owner) rows.push({ id: 'm:admin', title: '⚙️ Tetapan', description: 'Pekerja, cuti umum, jam sambilan, hari bekerja' })
  await waSendList(to, `🤖 *E-Leave*\nHai ${emp.nickname?.trim() || emp.full_name} 👋\n\nTekan *Menu* dan pilih.`, 'Menu', rows)
}

export async function sendManagerMenu(to: string) {
  await waSendList(to, '👔 *Menu pengurus*', 'Pilih', [
    { id: 'm:week', title: '🗓️ Bercuti minggu ini', description: 'Siapa bercuti minggu ini' },
    { id: 'm:today', title: '📅 Bercuti hari ini', description: 'Siapa bercuti hari ini' },
    { id: 'm:allbal', title: '👥 Baki pekerja', description: 'Gambar baki semua pekerja' },
    { id: 'm:staff', title: '🔎 Butiran seorang', description: 'Baki & rekod seorang pekerja' },
    { id: 'm:report', title: '📄 Laporan bulanan', description: 'Fail Excel untuk HR' },
  ])
}

// ─── 经理替员工登记(主要是 MC:员工口头说,HR 来登记) ─────────────────────────

export async function sendRecordForm(to: string, emp: WaEmployee) {
  const url = await createApplyLink(emp.id)
  const ok =
    !!url &&
    (await waSendLinkButton(
      to,
      '🏥 *Rekod MC pekerja*\n\nPilih pekerja dan tarikh (tarikh lepas dibenarkan). Cuti yang direkod terus diluluskan.\nJika pekerja sudah hantar gambar MC, ia akan dilampirkan secara automatik.\n\nPautan sah selama 30 minit.',
      'Buka borang',
      url
    ))
  if (!ok) await waSendText(to, T.gagal)
}

// ─── 请假:只用网页表格(专属链接,不用登录) ────────────────────────────────

function annualLeftText(inputs: Awaited<ReturnType<typeof loadReportInputs>>, empId: string): string {
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === empId)
  if (!yr) return ''
  return `Boleh mohon lagi:\n• Cuti tahunan: *${fmtNum(Math.max(yr.alBalance - yr.alPending, 0))} hari*\n• MC: *${fmtNum(Math.max(yr.mcEntitled - yr.mcTaken, 0))} hari*`
}

export async function sendApplyForm(to: string, emp: WaEmployee) {
  if (emp.employment_type !== 'full_time') {
    await waSendText(to, 'Pekerja sambilan tidak memohon cuti melalui E-Leave.')
    return
  }
  const inputs = await loadReportInputs(malaysiaToday().getFullYear(), { includeManagers: true })
  const balance = annualLeftText(inputs, emp.id)
  const url = await createApplyLink(emp.id)
  const ok =
    !!url &&
    (await waSendLinkButton(
      to,
      ['📝 *Mohon cuti*', balance ? `\n${balance}` : '', '\nTekan butang di bawah untuk buka borang. Pautan sah selama 30 minit.'].filter(Boolean).join('\n'),
      'Buka borang',
      url
    ))
  if (!ok) await waSendText(to, T.gagal)
}

// ─── 余额 / 记录(自己的) ─────────────────────────────────────────────────────

export async function sendMyBalance(to: string, emp: WaEmployee) {
  const year = malaysiaToday().getFullYear()
  const inputs = await loadReportInputs(year, { includeManagers: true })
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === emp.id)
  if (!yr) {
    await waSendText(to, 'Tiada baki cuti untuk akaun anda (pekerja sambilan).')
    return
  }
  const buttons = [{ id: 'm:apply', title: 'Mohon cuti' }, { id: 'm:rec', title: 'Rekod saya' }]
  const mcLeft = fmtNum(Math.max(yr.mcEntitled - yr.mcTaken, 0))
  // 首选:图片(和负责人看到的单人详情同一张),下面带按钮;失败才发文字
  const card = personCard(inputs, emp.id)
  if (card?.al) {
    const ok = await waSendButtons(
      to,
      [
        `Boleh mohon lagi: *${fmtNum(card.al.balance)} hari*`,
        card.al.pending > 0 ? `(${fmtNum(card.al.pending)} hari masih menunggu kelulusan)` : '',
        '',
        `🏥 Baki MC: ${mcLeft} hari`,
      ].filter((l, i) => l || i === 2).join('\n'),
      buttons,
      undefined,
      signedReportUrl('person', { id: emp.id, year: String(year), view: 'bal' })
    )
    if (ok) return
  }
  const lines = [
    `📊 *Baki cuti saya ${year}*`,
    '',
    '*Cuti Tahunan*',
    `Kelayakan: ${fmtNum(yr.alEntitled)}${yr.bf ? `  + dibawa ${fmtNum(yr.bf)}` : ''}`,
    `Diambil: ${fmtNum(yr.alApproved)}`,
    `Baki: ${fmtNum(yr.alBalance + yr.alPending)} hari`,
    ...(yr.alPending > 0 ? [`Menunggu kelulusan: ${fmtNum(yr.alPending)} hari`] : []),
    `*Boleh mohon lagi: ${fmtNum(yr.alBalance)} hari*`,
    '',
    `🏥 MC: ${fmtNum(yr.mcTaken)} / ${fmtNum(yr.mcEntitled)} digunakan → baki ${mcLeft}`,
  ]
  if (yr.unpaid > 0) lines.push(`💸 Tanpa gaji: ${fmtNum(yr.unpaid)} hari`)
  await waSendButtons(to, lines.join('\n'), buttons)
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
    await waSendButtons(to, 'Anda belum ada permohonan cuti.', [{ id: 'm:apply', title: 'Mohon cuti' }])
    return
  }
  // 员工不能自己取消,需要时请 HR / 负责人在网站处理
  const buttons = [{ id: 'm:apply', title: 'Mohon cuti' }, { id: 'm:bal', title: 'Baki cuti' }]
  const ok = await waSendButtons(
    to,
    '📋 Rekod cuti anda\nUntuk batalkan cuti, sila hubungi HR.',
    buttons,
    undefined,
    signedReportUrl('records', { id: emp.id })
  )
  if (ok) return
  const lines = ['📋 *Rekod cuti saya* (10 terkini)', '']
  for (const a of apps) lines.push(`• ${appSummary(a)}\n   ${statusLabel(a)}`)
  await waSendButtons(to, lines.join('\n'), buttons)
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
  wd: { list: 'Menunggu · tarik balik', ask: 'Tarik balik permohonan ini?' },
  rq: { list: 'Diluluskan · minta batal', ask: 'Minta pengurus batalkan cuti yang sudah diluluskan ini?' },
  wc: { list: 'Batalkan permintaan batal', ask: 'Kekalkan cuti ini (batalkan permintaan batal anda)?' },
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
    await waSendText(to, 'Tiada cuti yang boleh dibatalkan. Cuti yang sudah bermula hanya boleh diubah oleh pengurus.')
    return
  }
  await waSendList(
    to,
    'Cuti yang mana?',
    'Pilih',
    rows.slice(0, 10).map(({ a, k }) => ({
      id: `emp:${k}:${a.id}`,
      title: fmtRange(a.start_date, a.end_date).slice(0, 24),
      description: `${jenis(a.leave_type)} · ${CANCEL_TEXT[k].list}`,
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
    await waSendText(to, 'ℹ️ Cuti ini tidak boleh diubah lagi dengan cara ini. Tekan Menu > Rekod saya untuk status terkini.')
    return
  }
  await waSendButtons(to, `${CANCEL_TEXT[kind].ask}\n\n${appSummary(a as AppRow)}`, [
    { id: `ec:${kind}:${id}`, title: 'Ya' },
    { id: 'ec:no', title: 'Tidak' },
  ])
}

/** 员工按了「Ya」→ 真的执行(条件再检查一次,和 RLS policy 一样) */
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
    await waSendText(to, 'ℹ️ Tiada perubahan — status sudah berubah. Tekan Menu > Rekod saya untuk semak.')
    return
  }
  if (kind === 'wd') {
    await waSendText(to, `✅ Permohonan ditarik balik\n${appSummary(updated)}`)
  } else if (kind === 'wc') {
    await waSendText(to, `✅ Cuti anda kekal\n${appSummary(updated)}`)
  } else {
    await notifyCancellationRequested(emp, updated)
    await waSendText(to, `✅ Permintaan batal dihantar kepada pengurus\n${appSummary(updated)}\n\nAnda akan dimaklumkan melalui WhatsApp.`)
  }
}

/** 和 /api/notifications/cancellation-requested 一样:通知负责人(同一次只通知一次) */
async function notifyCancellationRequested(emp: WaEmployee, app: AppRow) {
  await supabaseAdmin.from('leave_applications').update({ cancellation_notified_at: new Date().toISOString() }).eq('id', app.id)
  const when = `${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
  await notifyManagers(`↩️ <b>Permintaan batal</b>\n${esc(emp.full_name)} · ${esc(jenis(app.leave_type))} · ${when}`, emp.id, undefined, {
    template: WA_TEMPLATES.cancelRequest,
    params: [emp.full_name, `${jenis(app.leave_type)}, ${when}`, appLink(`/approve/${app.id}`) ?? '-'],
    buttonPayloads: [`cc:${app.id}`, `cd:${app.id}`],
  })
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
    await waSendText(to, '✅ Tiada permohonan yang menunggu.')
    return
  }
  const names = await namesFor([...pending, ...cancels].map((a) => a.employee_id))
  const MAX = 8
  await waSendText(to, `⏳ ${total} permohonan menunggu${total > MAX ? ` — ${MAX} yang pertama dipaparkan` : ''}:`)
  let shown = 0
  for (const a of pending) {
    if (shown++ >= MAX) break
    await waSendButtons(
      to,
      `🆕 *${names.get(a.employee_id) ?? 'Pekerja'}*\n${appSummary(a)}${a.reason ? `\nSebab: ${a.reason}` : ''}`,
      [{ id: `a:${a.id}`, title: 'Luluskan' }, { id: `r:${a.id}`, title: 'Tolak' }]
    )
  }
  for (const a of cancels) {
    if (shown++ >= MAX) break
    await waSendButtons(
      to,
      `↩️ *${names.get(a.employee_id) ?? 'Pekerja'}* mahu batalkan:\n${appSummary(a)}`,
      [{ id: `cc:${a.id}`, title: 'Sahkan batal' }, { id: `cd:${a.id}`, title: 'Tolak batal' }]
    )
  }
}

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
    const ok = await waSendImage(to, signedReportUrl('week', { start: s }), `📅 Bercuti minggu ini (${fmtRange(s, e)})`)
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
  const title = range === 'today' ? `📅 Bercuti hari ini (${fmtRange(s, s)})` : `📅 Bercuti minggu ini (${fmtRange(s, e)})`
  if (apps.length === 0) {
    await waSendText(to, `${title}\n\nTiada sesiapa.`)
    return
  }
  const names = await namesFor(apps.map((a) => a.employee_id))
  const lines = [title, '']
  if (range === 'today') {
    for (const a of apps) lines.push(`• ${names.get(a.employee_id) ?? 'Pekerja'} — ${appSummary(a)}${a.status === 'pending' ? ' ⏳' : ''}`)
  } else {
    for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
      const iso = toLocalDateStr(d)
      const todays = apps.filter((a) => a.start_date <= iso && a.end_date >= iso)
      if (todays.length === 0) continue
      lines.push(`*${HARI[d.getDay()]} ${fmtRange(iso, iso)}*`)
      for (const a of todays) {
        const half = a.is_half_day ? (a.half_day_period === 'pm' ? ' (petang)' : ' (pagi)') : ''
        lines.push(`• ${names.get(a.employee_id) ?? 'Pekerja'} — ${jenis(a.leave_type)}${half}${a.status === 'pending' ? ' ⏳' : ''}`)
      }
      lines.push('')
    }
  }
  lines.push('⏳ = menunggu kelulusan')
  await waSendText(to, lines.join('\n').trim())
}

// ─── 选员工(分页):负责人看详情(bal:)、老板管理(adm:) 共用 ────────────────

export const STAFF_PAGE_RE = /^staff:(bal|adm):p:(\d+)$/
const PAGE_SIZE = 9

export async function sendStaffPicker(to: string, page = 0, purpose: 'bal' | 'adm' = 'bal') {
  let q = supabaseAdmin.from('employees').select('id, full_name, employee_no, employment_type, is_owner').eq('is_active', true)
  if (purpose === 'bal') q = q.eq('employment_type', 'full_time')
  const { data } = await q.order('full_name', { ascending: true })
  const all = ((data || []) as { id: string; full_name: string; employee_no: number | null; employment_type: string; is_owner: boolean | null }[])
    .filter((e) => purpose === 'bal' || !e.is_owner)
  const pages = Math.max(1, Math.ceil(all.length / PAGE_SIZE))
  const p = Math.min(Math.max(page, 0), pages - 1)
  const slice = all.slice(p * PAGE_SIZE, p * PAGE_SIZE + PAGE_SIZE)
  const rows = slice.map((e) => ({
    id: `${purpose}:${e.id}`,
    title: e.full_name.slice(0, 24),
    description: e.employment_type === 'part_time' ? 'Sambilan' : undefined,
  }))
  if (p + 1 < pages) rows.push({ id: `staff:${purpose}:p:${p + 1}`, title: 'Seterusnya ▶', description: `Halaman ${p + 2} / ${pages}` })
  else if (p > 0) rows.push({ id: `staff:${purpose}:p:0`, title: '◀ Kembali ke awal', description: undefined })
  await waSendList(to, `🔎 Pilih pekerja (halaman ${p + 1}/${pages})`, 'Pilih', rows)
}

export const REPORT_RE = /^rep:(\d{4})-(\d{2})$/

export async function sendReportChoice(to: string) {
  const now = malaysiaToday()
  const y = now.getFullYear()
  const m = now.getMonth() + 1
  const prevY = m === 1 ? y - 1 : y
  const prevM = m === 1 ? 12 : m - 1
  const pad = (n: number) => String(n).padStart(2, '0')
  await waSendButtons(to, '📄 Laporan bulan mana?\n\n(Bulan lain: taip contohnya *laporan 3*)', [
    { id: `rep:${y}-${pad(m)}`, title: `Bulan ini (${BULAN[m - 1]})` },
    { id: `rep:${prevY}-${pad(prevM)}`, title: `Bulan lepas (${BULAN[prevM - 1]})` },
  ])
}

import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from './supabaseAdmin'
import { normalizeWorkWeek, splitDaysByMonth, LEAVE_TYPE_LABELS, type WorkWeek } from './leaveRules'
import { buildMonthReport, buildYearReport, type ReportApp, type ReportEmployee, type HoursRow } from './reportData'
import { malaysiaToday } from './dateUtils'

// ─────────────────────────────────────────────────────────────────────────────
// 给负责人在 WhatsApp 查报表用(余额图片、个人详情、每月 Excel)。
// 计算规则和网站「报表」页完全一样(都用 lib/reportData.ts)。
//
// 图片 / Excel 由 /api/whatsapp/report/* 产生,WhatsApp 用链接去抓。
// 链接带签名和过期时间(1 小时),别人猜不到、过期就失效。
// ─────────────────────────────────────────────────────────────────────────────

const LINK_TTL_SECONDS = 60 * 60

export type ReportKind = 'balance' | 'month' | 'person'

const appUrl = () => (process.env.APP_URL || '').replace(/\/+$/, '')

function sign(payload: string): string {
  const secret = process.env.WHATSAPP_APP_SECRET || ''
  return createHmac('sha256', secret).update(payload).digest('hex').slice(0, 32)
}

/** 产生一条有签名、会过期的报表链接 */
export function signedReportUrl(kind: ReportKind, params: Record<string, string> = {}): string {
  const exp = String(Math.floor(Date.now() / 1000) + LINK_TTL_SECONDS)
  const q = new URLSearchParams({ ...params, exp })
  const sig = sign(`${kind}?${q.toString()}`)
  q.set('sig', sig)
  return `${appUrl()}/api/whatsapp/report/${kind}?${q.toString()}`
}

/** 检查链接签名;对的话回传参数(不含 exp/sig),否则 null */
export function verifyReportUrl(kind: ReportKind, search: URLSearchParams): Record<string, string> | null {
  if (!process.env.WHATSAPP_APP_SECRET) return null
  const sig = search.get('sig') || ''
  const exp = Number(search.get('exp') || 0)
  if (!exp || exp < Date.now() / 1000) return null
  const q = new URLSearchParams(search)
  q.delete('sig')
  const expected = Buffer.from(sign(`${kind}?${q.toString()}`))
  const got = Buffer.from(sig)
  if (expected.length !== got.length || !timingSafeEqual(expected, got)) return null
  const out: Record<string, string> = {}
  q.forEach((v, k) => { if (k !== 'exp') out[k] = v })
  return out
}

// ─── 读资料(和网站报表页同一套查询) ─────────────────────────────────────────

export type ReportInputs = {
  year: number
  employees: ReportEmployee[]
  apps: ReportApp[]
  hours: HoursRow[]
  holidayDates: string[]
  workWeek: WorkWeek
}

export async function loadReportInputs(year: number, opts: { includeManagers?: boolean } = {}): Promise<ReportInputs> {
  const [empRes, appRes, holRes, hoursRes, wwRes] = await Promise.all([
    supabaseAdmin
      .from('employees')
      .select('id, employee_no, full_name, date_of_commencement, employment_type, is_active, annual_leave_carry_forward, annual_leave_entitlement_override, role')
      .order('employee_no', { ascending: true }),
    supabaseAdmin
      .from('leave_applications')
      .select('id, employee_id, leave_type, start_date, end_date, is_half_day, half_day_period, total_days, status, cancellation_status, remarks')
      .in('status', ['approved', 'pending'])
      .lte('start_date', `${year}-12-31`)
      .gte('end_date', `${year}-01-01`),
    supabaseAdmin.from('public_holidays').select('holiday_date').eq('is_enabled', true),
    supabaseAdmin.from('monthly_work_hours').select('employee_id, month, total_hours').eq('year', year),
    supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle(),
  ])
  if (empRes.error || appRes.error || holRes.error || hoursRes.error) throw new Error('could not load report data')
  // 和网站报表页一样:不列负责人
  const employees = ((empRes.data || []) as ReportEmployee[]).filter(
    (e) => e && (opts.includeManagers || (e.role !== 'manager' && (e.full_name || '').toUpperCase() !== 'CHEW HONG YI'))
  )
  return {
    year,
    employees,
    apps: (appRes.data || []) as ReportApp[],
    hours: (hoursRes.data || []) as HoursRow[],
    holidayDates: (holRes.data || []).map((h: { holiday_date: string }) => h.holiday_date),
    workWeek: normalizeWorkWeek(wwRes.data?.value),
  }
}

export const fmtNum = (n: number) => (Math.round(n * 10) / 10).toString()

export function currentYearMonth(): { year: number; month: number } {
  const d = malaysiaToday()
  return { year: d.getFullYear(), month: d.getMonth() + 1 }
}

/** 「月报 11」「月报 2026-11」「laporan 3」→ 年月;没写就是这个月 */
export function parseMonthArg(arg: string): { year: number; month: number } | null {
  const now = currentYearMonth()
  const s = arg.trim()
  if (!s) return now
  let m = /^(\d{4})[-/.](\d{1,2})$/.exec(s)
  if (m) {
    const month = Number(m[2])
    return month >= 1 && month <= 12 ? { year: Number(m[1]), month } : null
  }
  m = /^(\d{1,2})$/.exec(s)
  if (m) {
    const month = Number(m[1])
    if (month < 1 || month > 12) return null
    // 写比这个月还大的月份,当作去年的(例如一月时问「月报 12」)
    return { year: month > now.month ? now.year - 1 : now.year, month }
  }
  return null
}

// ─── 个人详情(纯文字) ────────────────────────────────────────────────────────

export function personDetailText(inputs: ReportInputs, empId: string): string | null {
  const emp = inputs.employees.find((e) => e.id === empId)
  if (!emp) return null
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === empId)
  const lines: string[] = [`👤 *${emp.full_name}*${emp.employee_no ? ` (#${emp.employee_no})` : ''}`, `📅 ${inputs.year}`, '']

  if (!yr) {
    lines.push('Part-time / no leave balance.')
  } else {
    lines.push(
      '*Annual Leave / Cuti Tahunan*',
      `Entitled: ${fmtNum(yr.alEntitled)}  ·  B/F: ${fmtNum(yr.bf)}`,
      `Taken: ${fmtNum(yr.alApproved)}${yr.alPending > 0 ? `  ·  Pending: ${fmtNum(yr.alPending)}` : ''}`,
      `*Balance: ${fmtNum(yr.alBalance)} days*`,
      '',
      `🏥 MC: ${fmtNum(yr.mcTaken)} / ${fmtNum(yr.mcEntitled)}`,
      `💸 Unpaid: ${fmtNum(yr.unpaid)}`,
      `👶 Maternity/Paternity: ${fmtNum(yr.other)}`
    )
  }

  const recent = inputs.apps
    .filter((a) => a.employee_id === empId)
    .sort((a, b) => b.start_date.localeCompare(a.start_date))
    .slice(0, 5)
  if (recent.length > 0) {
    lines.push('', '*Recent / Terkini*')
    for (const a of recent) {
      const type = (LEAVE_TYPE_LABELS[a.leave_type] ?? a.leave_type).replace(/\s*\(.*\)$/, '')
      const range = a.start_date === a.end_date ? a.start_date : `${a.start_date} → ${a.end_date}`
      const st = a.status === 'pending' ? ' ⏳' : a.cancellation_status === 'requested' ? ' ↩️' : ''
      lines.push(`• ${range} · ${type} · ${fmtNum(Number(a.total_days))}d${st}`)
    }
  }
  return lines.join('\n')
}

// ─── 个人详情(图片版要的资料) ─────────────────────────────────────────────────

export type PersonCard = {
  name: string
  no: number | null
  year: number
  partTime: boolean
  al?: { entitled: number; bf: number; taken: number; pending: number; balance: number }
  mc?: { taken: number; entitled: number }
  unpaid?: number
  other?: number
  records: { start: string; end: string; type: string; days: number; half: string | null; status: 'approved' | 'pending' | 'cancel_req' }[]
}

const TYPE_SHORT: Record<string, string> = {
  annual: 'Annual / Tahunan',
  medical: 'MC / Sakit',
  unpaid: 'Unpaid / Tanpa Gaji',
  maternity: 'Maternity / Bersalin',
  paternity: 'Paternity',
}

export function personCard(inputs: ReportInputs, empId: string): PersonCard | null {
  const emp = inputs.employees.find((e) => e.id === empId)
  if (!emp) return null
  const yr = buildYearReport(inputs).fullTime.find((r) => r.emp.id === empId)
  const records = inputs.apps
    .filter((a) => a.employee_id === empId)
    .sort((a, b) => b.start_date.localeCompare(a.start_date))
    .map((a) => ({
      start: a.start_date,
      end: a.end_date,
      type: TYPE_SHORT[a.leave_type] ?? a.leave_type,
      days: Number(a.total_days),
      half: a.is_half_day ? (a.half_day_period === 'pm' ? 'PM' : 'AM') : null,
      status: (a.status === 'pending' ? 'pending' : a.cancellation_status === 'requested' ? 'cancel_req' : 'approved') as PersonCard['records'][number]['status'],
    }))
  if (!yr) return { name: emp.full_name, no: emp.employee_no, year: inputs.year, partTime: true, records }
  return {
    name: emp.full_name,
    no: emp.employee_no,
    year: inputs.year,
    partTime: false,
    al: { entitled: yr.alEntitled, bf: yr.bf, taken: yr.alApproved, pending: yr.alPending, balance: yr.alBalance },
    mc: { taken: yr.mcTaken, entitled: yr.mcEntitled },
    unpaid: yr.unpaid,
    other: yr.other,
    records,
  }
}

/** 图片下面那一行字(通知预览 / 搜索聊天记录时看得到) */
export function personCaption(c: PersonCard): string {
  const head = `👤 ${c.name}${c.no ? ` (#${c.no})` : ''}`
  if (!c.al) return `${head} · ${c.year}`
  return `${head} · Baki cuti tahunan / AL balance: *${fmtNum(c.al.balance)} hari*`
}

/** 用名字找员工(不分大小写,部分符合就算) */
export function findEmployees(inputs: ReportInputs, query: string): ReportEmployee[] {
  const q = query.trim().toLowerCase()
  if (!q) return []
  const active = inputs.employees.filter((e) => e.is_active)
  const byNo = /^#?(\d+)$/.exec(q)
  if (byNo) return active.filter((e) => String(e.employee_no) === byNo[1])
  return active.filter((e) => (e.full_name || '').toLowerCase().includes(q))
}

// ─── 余额图片要的资料 ─────────────────────────────────────────────────────────

export type BalanceRow = { name: string; no: number | null; entitled: number; bf: number; taken: number; pending: number; balance: number }

export function balanceRows(inputs: ReportInputs): BalanceRow[] {
  return buildYearReport(inputs)
    .fullTime.filter((r) => r.emp.is_active)
    .map((r) => ({
      name: r.emp.full_name,
      no: r.emp.employee_no,
      entitled: r.alEntitled,
      bf: r.bf,
      taken: r.alApproved,
      pending: r.alPending,
      balance: r.alBalance,
    }))
}

// ─── 每月 Excel ───────────────────────────────────────────────────────────────

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export async function buildMonthWorkbook(inputs: ReportInputs, month: number): Promise<Buffer> {
  const ExcelJS = (await import('exceljs')).default
  const { year, apps, holidayDates, workWeek } = inputs
  const mr = buildMonthReport({ ...inputs, month })
  const yr = buildYearReport(inputs)
  const yearByEmp = new Map(yr.fullTime.map((r) => [r.emp.id, r]))
  const label = `${MONTHS[month - 1]} ${year}`

  const wb = new ExcelJS.Workbook()
  wb.creator = 'E-Leave'
  wb.created = new Date()

  const headerStyle = (ws: import('exceljs').Worksheet, row = 1) => {
    const r = ws.getRow(row)
    r.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    r.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B6BCB' } }
    r.alignment = { vertical: 'middle', wrapText: true }
    r.height = 30
  }

  // 1) 本月总表
  const s1 = wb.addWorksheet(`Summary ${MONTHS[month - 1]}`, { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] })
  s1.columns = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 34 },
    { header: `AL taken (${label})`, key: 'al', width: 12 },
    { header: `MC (${label})`, key: 'mc', width: 10 },
    { header: `Unpaid (${label})`, key: 'unpaid', width: 11 },
    { header: `Mat/Pat (${label})`, key: 'other', width: 11 },
    { header: `AL entitled ${year}`, key: 'ent', width: 11 },
    { header: 'B/F', key: 'bf', width: 7 },
    { header: `AL taken ${year} (approved)`, key: 'ytd', width: 13 },
    { header: 'AL pending', key: 'pend', width: 10 },
    { header: 'AL balance', key: 'bal', width: 10 },
    { header: `MC taken ${year}`, key: 'mcy', width: 10 },
    { header: 'MC entitled', key: 'mce', width: 10 },
  ]
  headerStyle(s1)
  for (const r of mr.fullTime) {
    const y = yearByEmp.get(r.emp.id)
    const row = s1.addRow({
      no: r.emp.employee_no ?? '',
      name: r.emp.full_name + (r.emp.is_active ? '' : ' (inactive)'),
      al: r.annual, mc: r.medical, unpaid: r.unpaid, other: r.other,
      ent: y?.alEntitled ?? '', bf: y?.bf ?? '', ytd: y?.alApproved ?? '', pend: y?.alPending ?? '',
      bal: y?.alBalance ?? '', mcy: y?.mcTaken ?? '', mce: y?.mcEntitled ?? '',
    })
    if (y && y.alBalance <= 2) row.getCell('bal').font = { bold: true, color: { argb: 'FFC62828' } }
  }
  const tot = s1.addRow({ name: 'TOTAL', al: mr.totals.annual, mc: mr.totals.medical, unpaid: mr.totals.unpaid, other: mr.totals.other })
  tot.font = { bold: true }
  if (mr.pendingCount > 0) s1.addRow({ name: `Note: ${mr.pendingCount} application(s) this month still pending, not counted above.` })

  // 2) 全年年假(每月)
  const s2 = wb.addWorksheet(`Annual Leave ${year}`, { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] })
  s2.columns = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 34 },
    ...MONTHS.map((m, i) => ({ header: m, key: `m${i + 1}`, width: 7 })),
    { header: 'Total', key: 'total', width: 8 },
    { header: 'Entitled + B/F', key: 'ent', width: 12 },
    { header: 'Balance', key: 'bal', width: 9 },
  ]
  headerStyle(s2)
  const approvedAnnual = apps.filter((a) => a.status === 'approved' && a.leave_type === 'annual')
  for (const r of yr.fullTime) {
    const per: Record<string, number> = {}
    for (const a of approvedAnnual.filter((x) => x.employee_id === r.emp.id)) {
      const split = splitDaysByMonth(a, holidayDates, workWeek)
      for (const [k, v] of Object.entries(split)) {
        if (k.startsWith(`${year}-`)) per[`m${Number(k.slice(5, 7))}`] = (per[`m${Number(k.slice(5, 7))}`] || 0) + v
      }
    }
    const total = Object.values(per).reduce((s, v) => s + v, 0)
    const row = s2.addRow({
      no: r.emp.employee_no ?? '', name: r.emp.full_name, ...per, total,
      ent: r.alEntitled + r.bf, bal: r.alBalance,
    })
    if (r.alBalance <= 2) row.getCell('bal').font = { bold: true, color: { argb: 'FFC62828' } }
  }

  // 3) 本月明细
  const s3 = wb.addWorksheet(`Details ${MONTHS[month - 1]}`, { views: [{ state: 'frozen', ySplit: 1 }] })
  s3.columns = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 30 },
    { header: 'Leave type', key: 'type', width: 22 },
    { header: 'From', key: 'from', width: 12 },
    { header: 'To', key: 'to', width: 12 },
    { header: 'Half day', key: 'half', width: 9 },
    { header: `Days in ${label}`, key: 'days', width: 11 },
    { header: 'Total days', key: 'total', width: 10 },
    { header: 'Note', key: 'note', width: 26 },
  ]
  headerStyle(s3)
  const lines = mr.fullTime.flatMap((r) => r.lines.map((l) => ({ r, l })))
  lines.sort((a, b) => a.l.app.start_date.localeCompare(b.l.app.start_date))
  for (const { r, l } of lines) {
    s3.addRow({
      no: r.emp.employee_no ?? '', name: r.emp.full_name,
      type: LEAVE_TYPE_LABELS[l.app.leave_type] ?? l.app.leave_type,
      from: l.app.start_date, to: l.app.end_date,
      half: l.app.is_half_day ? (l.app.half_day_period || 'yes') : '',
      days: l.days, total: Number(l.app.total_days),
      note: l.app.cancellation_status === 'requested' ? 'Cancellation requested' : '',
    })
  }
  if (lines.length === 0) s3.addRow({ name: `No approved leave in ${label}.` })

  // 4) 兼职工时(有兼职员工才加)
  if (mr.partTime.length > 0) {
    const s4 = wb.addWorksheet(`Part-time ${MONTHS[month - 1]}`)
    s4.columns = [
      { header: 'No', key: 'no', width: 6 },
      { header: 'Name', key: 'name', width: 34 },
      { header: `Hours (${label})`, key: 'hours', width: 14 },
    ]
    headerStyle(s4)
    for (const r of mr.partTime) s4.addRow({ no: r.emp.employee_no ?? '', name: r.emp.full_name, hours: r.hours ?? 'Not entered' })
  }

  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf as ArrayBuffer)
}

import { createHmac, timingSafeEqual } from 'crypto'
import { supabaseAdmin } from './supabaseAdmin'
import { normalizeWorkWeek, splitDaysByMonth, LEAVE_TYPE_LABELS, type WorkWeek } from './leaveRules'
import { buildMonthReport, buildYearReport, isImported, monthLabel, type ReportApp, type ReportEmployee, type HoursRow } from './reportData'
import { malaysiaToday } from './dateUtils'
import { unstable_noStore as noStore } from 'next/cache'
import { attachYearCarry } from './yearClose'

// ─────────────────────────────────────────────────────────────────────────────
// 给负责人在 WhatsApp 查报表用(余额图片、个人详情、每月 Excel)。
// 计算规则和网站「报表」页完全一样(都用 lib/reportData.ts)。
//
// 图片 / Excel 由 /api/whatsapp/report/* 产生,WhatsApp 用链接去抓。
// 链接带签名和过期时间(1 小时),别人猜不到、过期就失效。
// ─────────────────────────────────────────────────────────────────────────────

const LINK_TTL_SECONDS = 60 * 60

export type ReportKind = 'balance' | 'month' | 'person' | 'records' | 'week'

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
  /** 全部员工(含负责人)的名字,给「谁批的」用 */
  allNames?: Record<string, string>
}

/** 报表用的申请(多了几栏给 Excel 明细用) */
export type ReportAppFull = ReportApp & {
  reason?: string | null
  created_at?: string | null
  approved_by?: string | null
  approved_at?: string | null
  mc_attachment_path?: string | null
}

export async function loadReportInputs(year: number, opts: { includeManagers?: boolean } = {}): Promise<ReportInputs> {
  noStore() // 一定要读最新的资料,不能用 Next 的缓存
  const [empRes, appRes, holRes, hoursRes, wwRes] = await Promise.all([
    supabaseAdmin
      .from('employees')
      .select('id, employee_no, full_name, date_of_commencement, employment_type, is_active, annual_leave_carry_forward, annual_leave_entitlement_override, role, exclude_from_reports, pay_basis')
      .order('employee_no', { ascending: true }),
    supabaseAdmin
      .from('leave_applications')
      .select('id, employee_id, leave_type, start_date, end_date, is_half_day, half_day_period, total_days, status, cancellation_status, remarks, reason, created_at, approved_by, approved_at, mc_attachment_path')
      .in('status', ['approved', 'pending'])
      .lte('start_date', `${year}-12-31`)
      .gte('end_date', `${year}-01-01`),
    supabaseAdmin.from('public_holidays').select('holiday_date').eq('is_enabled', true),
    supabaseAdmin.from('monthly_work_hours').select('employee_id, month, total_hours').eq('year', year),
    supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle(),
  ])
  if (empRes.error || appRes.error || holRes.error || hoursRes.error) throw new Error('could not load report data')
  // 不列入报表的人用 exclude_from_reports 标记(老板、系统管理员)。HR 就算是经理也要列入。
  const employees0 = ((empRes.data || []) as ReportEmployee[]).filter(
    (e) => e && (opts.includeManagers || !e.exclude_from_reports)
  )
  const employees = await attachYearCarry(supabaseAdmin, year, employees0)
  return {
    year,
    employees,
    apps: (appRes.data || []) as ReportApp[],
    hours: (hoursRes.data || []) as HoursRow[],
    holidayDates: (holRes.data || []).map((h: { holiday_date: string }) => h.holiday_date),
    workWeek: normalizeWorkWeek(wwRes.data?.value),
    allNames: Object.fromEntries(((empRes.data || []) as ReportEmployee[]).map((e) => [e.id, e.full_name])),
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
  const lines: string[] = [`👤 *${emp.full_name}*`, `📅 ${inputs.year}`, '']

  if (!yr) {
    lines.push('Pekerja separuh masa / tiada baki cuti.')
  } else {
    lines.push(
      '*Cuti Tahunan*',
      `Kelayakan: ${fmtNum(yr.alEntitled)}  ·  Dibawa: ${fmtNum(yr.bf)}`,
      `Diambil: ${fmtNum(yr.alApproved)}${yr.alPending > 0 ? `  ·  Menunggu: ${fmtNum(yr.alPending)}` : ''}`,
      `*Baki: ${fmtNum(yr.alBalance)} hari*`,
      '',
      `🏥 MC: ${fmtNum(yr.mcTaken)} / ${fmtNum(yr.mcEntitled)}`,
      `💸 Tanpa gaji: ${fmtNum(yr.unpaid)}`,
      `👶 Bersalin/Paterniti: ${fmtNum(yr.other)}`
    )
  }

  const recent = inputs.apps
    .filter((a) => a.employee_id === empId)
    .sort((a, b) => b.start_date.localeCompare(a.start_date))
    .slice(0, 5)
  if (recent.length > 0) {
    lines.push('', '*Terkini*')
    for (const a of recent) {
      const type = TYPE_SHORT[a.leave_type] ?? a.leave_type
      const range = isImported(a.remarks) ? monthLabel(a.start_date) : a.start_date === a.end_date ? a.start_date : `${a.start_date} → ${a.end_date}`
      const st = a.status === 'pending' ? ' ⏳' : a.cancellation_status === 'requested' ? ' ↩️' : ''
      lines.push(`• ${range} · ${type} · ${fmtNum(Number(a.total_days))} hari${st}`)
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
  replacement?: number
  records: { start: string; end: string; type: string; days: number; half: string | null; status: 'approved' | 'pending' | 'cancel_req'; noDate?: boolean }[]
}

const TYPE_SHORT: Record<string, string> = {
  annual: 'Cuti Tahunan',
  medical: 'Cuti Sakit (MC)',
  unpaid: 'Tanpa Gaji',
  maternity: 'Bersalin',
  paternity: 'Paterniti',
  replacement: 'Cuti Ganti',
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
      noDate: isImported(a.remarks),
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
    replacement: yr.replacement,
    records,
  }
}

/** 图片下面那一行字(通知预览 / 搜索聊天记录时看得到) */
export function personCaption(c: PersonCard): string {
  const head = `👤 ${c.name}`
  if (!c.al) return `${head} · ${c.year}`
  return `${head} · Baki cuti tahunan: *${fmtNum(c.al.balance)} hari*`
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
  type WS = import('exceljs').Worksheet
  const { year, holidayDates, workWeek } = inputs
  // Excel 只放「已批准」的假;待审批的在 WhatsApp 发报表前先提醒负责人
  const apps = (inputs.apps as ReportAppFull[]).filter((a) => a.status === 'approved')
  const mr = buildMonthReport({ ...inputs, apps, month })
  const yr = buildYearReport({ ...inputs, apps })
  const yearByEmp = new Map(yr.fullTime.map((r) => [r.emp.id, r]))
  const names = inputs.allNames || {}
  const label = `${MONTHS[month - 1]} ${year}`
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  const asAt = `${lastDay} ${MONTHS[month - 1]} ${year}`
  const upTo = month === 1 ? 'Jan' : `Jan–${MONTHS[month - 1]}`
  const generated = new Date().toLocaleString('en-GB', {
    timeZone: 'Asia/Kuala_Lumpur', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
  })

  // 每人每月已批准的天数(跨月的假按工作日分摊),用来算「截至月底」的已用 / 余额
  const perMonth = new Map<string, Record<string, Record<number, number>>>() // emp → type → month → days
  for (const a of apps) {
    for (const [ym, v] of Object.entries(splitDaysByMonth(a, holidayDates, workWeek))) {
      if (!ym.startsWith(`${year}-`)) continue
      const m = Number(ym.slice(5, 7))
      const byType = perMonth.get(a.employee_id) || {}
      byType[a.leave_type] = byType[a.leave_type] || {}
      byType[a.leave_type][m] = (byType[a.leave_type][m] || 0) + v
      perMonth.set(a.employee_id, byType)
    }
  }
  const takenTo = (empId: string, type: string, m: number) => {
    const t = perMonth.get(empId)?.[type] || {}
    let sum = 0
    for (let i = 1; i <= m; i++) sum += t[i] || 0
    return Math.round(sum * 10) / 10
  }

  const toDate = (iso?: string | null) => {
    if (!iso) return null
    const [y, m, d] = iso.slice(0, 10).split('-').map(Number)
    return new Date(Date.UTC(y, m - 1, d))
  }
  const DATE_FMT = 'dd/mm/yyyy'
  const thin = { style: 'thin' as const, color: { argb: 'FFD9E1EA' } }

  const wb = new ExcelJS.Workbook()
  wb.creator = 'E-Leave'
  wb.created = new Date()

  /** 标题(第 1–2 行)+ 表头(第 4 行),冻结表头、筛选、横向打印、一页宽、每页重复表头 */
  const setup = (ws: WS, title: string, cols: { header: string; key: string; width: number; date?: boolean; num?: boolean }[]) => {
    ws.columns = cols.map((c) => ({ key: c.key, width: c.width, style: c.date ? { numFmt: DATE_FMT } : c.num ? { numFmt: '0.##' } : {} }))
    ws.getCell('A1').value = `Pure Water House · ${title}`
    ws.getCell('A1').font = { bold: true, size: 14 }
    ws.getCell('A2').value = `Approved leave only · Generated ${generated} (MYT) by E-Leave`
    ws.getCell('A2').font = { italic: true, size: 9, color: { argb: 'FF64748B' } }
    const h = ws.getRow(4)
    cols.forEach((c, i) => { h.getCell(i + 1).value = c.header })
    h.font = { bold: true, color: { argb: 'FFFFFFFF' } }
    h.alignment = { vertical: 'middle', wrapText: true }
    h.height = 46
    cols.forEach((_, i) => { h.getCell(i + 1).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0B6BCB' } } })
    ws.views = [{ state: 'frozen', ySplit: 4, xSplit: 2 }]
    ws.autoFilter = { from: { row: 4, column: 1 }, to: { row: 4, column: cols.length } }
    ws.pageSetup = {
      orientation: 'landscape', paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0,
      printTitlesRow: '4:4', margins: { left: 0.4, right: 0.4, top: 0.5, bottom: 0.5, header: 0.2, footer: 0.2 },
    }
    ws.headerFooter = { oddFooter: '&LPure Water House · E-Leave&RPage &P of &N' }
  }
  const border = (ws: WS, from: number, ncols: number) => {
    for (let r = from; r <= ws.rowCount; r++) {
      const row = ws.getRow(r)
      for (let c = 1; c <= ncols; c++) row.getCell(c).border = { top: thin, bottom: thin, left: thin, right: thin }
    }
  }

  // 1) 本月总表
  const s1 = wb.addWorksheet(`Summary ${MONTHS[month - 1]}`)
  const c1 = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 32 },
    { header: `AL taken\n${label}`, key: 'al', width: 11, num: true },
    { header: `MC\n${label}`, key: 'mc', width: 10, num: true },
    { header: `Unpaid\n${label}`, key: 'unpaid', width: 10, num: true },
    { header: `Mat/Pat\n${label}`, key: 'other', width: 10, num: true },
    { header: `Replacement\n${label}`, key: 'rep', width: 12, num: true },
    { header: `AL entitled\n${year}`, key: 'ent', width: 11, num: true },
    { header: 'B/F', key: 'bf', width: 7, num: true },
    { header: `AL taken\n${upTo}`, key: 'ytd', width: 11, num: true },
    { header: `AL balance\nas at ${asAt}`, key: 'bal', width: 14, num: true },
    { header: `MC taken\n${upTo}`, key: 'mcy', width: 11, num: true },
    { header: 'MC entitled', key: 'mce', width: 10, num: true },
    { header: 'Note', key: 'note', width: 24 },
  ]
  setup(s1, `Leave Report ${label}`, c1)
  for (const r of mr.fullTime) {
    const y = yearByEmp.get(r.emp.id)
    const ytd = takenTo(r.emp.id, 'annual', month)
    const bal = y ? Math.round((y.alEntitled + y.bf - ytd) * 10) / 10 : null
    const row = s1.addRow({
      no: r.emp.employee_no ?? '',
      name: r.emp.full_name + (r.emp.is_active ? '' : ' (inactive)'),
      al: r.annual, mc: r.medical, unpaid: r.unpaid, other: r.other, rep: r.replacement,
      ent: y?.alEntitled ?? '', bf: y?.bf ?? '', ytd: y ? ytd : '', bal: bal ?? '',
      mcy: y ? takenTo(r.emp.id, 'medical', month) : '', mce: y?.mcEntitled ?? '',
      note: r.cancellationRequested ? 'Cancellation requested' : '',
    })
    if (bal != null && bal <= 2) row.getCell('bal').font = { bold: true, color: { argb: 'FFC62828' } }
    if (r.unpaid > 0) row.getCell('unpaid').font = { bold: true, color: { argb: 'FFB45309' } }
  }
  const tot = s1.addRow({ name: 'TOTAL', al: mr.totals.annual, mc: mr.totals.medical, unpaid: mr.totals.unpaid, other: mr.totals.other, rep: mr.totals.replacement })
  tot.font = { bold: true }
  border(s1, 5, c1.length)
  s1.addRow({})
  s1.addRow({ name: `AL balance = entitled + B/F − AL taken from 1 Jan to ${asAt}. Weekends and public holidays are not counted.` }).font = { size: 9, color: { argb: 'FF64748B' } }

  // 2) 全年年假(每月,到本月为止)
  const s2 = wb.addWorksheet(`Annual Leave ${year}`)
  const months = MONTHS.slice(0, month)
  const c2 = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 32 },
    ...months.map((m, i) => ({ header: m, key: `m${i + 1}`, width: 7, num: true })),
    { header: `Total\n${upTo}`, key: 'total', width: 10, num: true },
    { header: 'Entitled + B/F', key: 'ent', width: 12, num: true },
    { header: `Balance\nas at ${asAt}`, key: 'bal', width: 14, num: true },
  ]
  setup(s2, `Annual Leave ${year} by month (up to ${label})`, c2)
  for (const r of yr.fullTime) {
    const t = perMonth.get(r.emp.id)?.annual || {}
    const per: Record<string, number> = {}
    for (let i = 1; i <= month; i++) if (t[i]) per[`m${i}`] = Math.round(t[i] * 10) / 10
    const total = takenTo(r.emp.id, 'annual', month)
    const bal = Math.round((r.alEntitled + r.bf - total) * 10) / 10
    const row = s2.addRow({ no: r.emp.employee_no ?? '', name: r.emp.full_name, ...per, total, ent: r.alEntitled + r.bf, bal })
    if (bal <= 2) row.getCell('bal').font = { bold: true, color: { argb: 'FFC62828' } }
  }
  border(s2, 5, c2.length)

  // 2b) 全年 MC、无薪假(每月,到本月为止)—— HR 算薪水最看重这两样
  const monthSheet = (type: string, title: string, withEnt: boolean) => {
    const ws = wb.addWorksheet(`${title} ${year}`)
    const cols = [
      { header: 'No', key: 'no', width: 6 },
      { header: 'Name', key: 'name', width: 32 },
      ...months.map((m, i) => ({ header: m, key: `m${i + 1}`, width: 7, num: true })),
      { header: `Total\n${upTo}`, key: 'total', width: 10, num: true },
      ...(withEnt
        ? [{ header: `Entitled\n${year}`, key: 'ent', width: 10, num: true }, { header: `Balance\nas at ${asAt}`, key: 'bal', width: 14, num: true }]
        : []),
    ]
    setup(ws, `${title} ${year} by month (up to ${label})`, cols)
    for (const r of yr.fullTime) {
      const t = perMonth.get(r.emp.id)?.[type] || {}
      const per: Record<string, number> = {}
      for (let i = 1; i <= month; i++) if (t[i]) per[`m${i}`] = Math.round(t[i] * 10) / 10
      const total = takenTo(r.emp.id, type, month)
      const extra = withEnt ? { ent: r.mcEntitled, bal: Math.round((r.mcEntitled - total) * 10) / 10 } : {}
      ws.addRow({ no: r.emp.employee_no ?? '', name: r.emp.full_name, ...per, total, ...extra })
    }
    border(ws, 5, cols.length)
  }
  monthSheet('medical', 'MC', true)
  monthSheet('unpaid', 'Unpaid', false)

  // 3) 本月明细
  const s3 = wb.addWorksheet(`Details ${MONTHS[month - 1]}`)
  const c3 = [
    { header: 'No', key: 'no', width: 6 },
    { header: 'Name', key: 'name', width: 28 },
    { header: 'Leave type', key: 'type', width: 20 },
    { header: 'From', key: 'from', width: 12, date: true },
    { header: 'To', key: 'to', width: 12, date: true },
    { header: 'Half day', key: 'half', width: 9 },
    { header: `Days in\n${label}`, key: 'days', width: 10, num: true },
    { header: 'Total days', key: 'total', width: 9, num: true },
    { header: 'MC slip', key: 'mcslip', width: 10 },
    { header: 'Reason', key: 'reason', width: 30 },
    { header: 'Applied on', key: 'applied', width: 12, date: true },
    { header: 'Approved by', key: 'by', width: 20 },
    { header: 'Approved on', key: 'on', width: 12, date: true },
    { header: 'Note', key: 'note', width: 22 },
  ]
  setup(s3, `Leave Details ${label}`, c3)
  const lines = mr.fullTime.flatMap((r) => r.lines.map((l) => ({ r, a: l.app as ReportAppFull, days: l.days })))
  lines.sort((x, y) => x.a.start_date.localeCompare(y.a.start_date) || x.r.emp.full_name.localeCompare(y.r.emp.full_name))
  for (const { r, a, days } of lines) {
    const isMc = a.leave_type === 'medical'
    const imported = isImported(a.remarks)
    const row = s3.addRow({
      no: r.emp.employee_no ?? '', name: r.emp.full_name,
      type: LEAVE_TYPE_LABELS[a.leave_type] ?? a.leave_type,
      from: imported ? null : toDate(a.start_date), to: imported ? null : toDate(a.end_date),
      half: imported ? '' : a.is_half_day ? (a.half_day_period === 'pm' ? 'PM' : 'AM') : '',
      days, total: Number(a.total_days),
      mcslip: isMc && !imported ? (a.mc_attachment_path ? 'Yes' : 'MISSING') : '',
      reason: a.reason || '',
      applied: imported ? null : toDate(a.created_at), by: imported ? '' : a.approved_by ? names[a.approved_by] ?? '' : '', on: imported ? null : toDate(a.approved_at),
      note: imported ? 'From HR Excel (no dates)' : a.cancellation_status === 'requested' ? 'Cancellation requested' : '',
    })
    row.getCell('reason').alignment = { wrapText: true, vertical: 'top' }
    if (isMc && !imported && !a.mc_attachment_path) row.getCell('mcslip').font = { bold: true, color: { argb: 'FFC62828' } }
  }
  if (lines.length === 0) s3.addRow({ name: `No approved leave in ${label}.` })
  border(s3, 5, c3.length)

  // 4) 兼职工时(有兼职员工才加)
  if (mr.partTime.length > 0) {
    const s4 = wb.addWorksheet(`Part-time ${MONTHS[month - 1]}`)
    const c4 = [
      { header: 'No', key: 'no', width: 6 },
      { header: 'Name', key: 'name', width: 32 },
      { header: 'Pay', key: 'pay', width: 10 },
      { header: `Hours\n${label}`, key: 'hours', width: 12, num: true },
      { header: `Days worked\n${label}`, key: 'days', width: 13, num: true },
    ]
    setup(s4, `Part-time Hours / Days ${label}`, c4)
    for (const r of mr.partTime) {
      const daily = r.emp.pay_basis === 'daily'
      const v = r.hours ?? 'Not entered'
      s4.addRow({ no: r.emp.employee_no ?? '', name: r.emp.full_name, pay: daily ? 'Daily' : 'Hourly', hours: daily ? '' : v, days: daily ? v : '' })
    }
    border(s4, 5, c4.length)
  }

  const buf = await wb.xlsx.writeBuffer()
  return Buffer.from(buf as ArrayBuffer)
}

/** 这个月还有几笔没定案的(待审批 / 申请取消中)—— 发报表前提醒负责人 */
export async function undecidedInMonth(year: number, month: number): Promise<{ pending: number; cancels: number }> {
  const start = `${year}-${String(month).padStart(2, '0')}-01`
  const end = `${year}-${String(month).padStart(2, '0')}-${String(new Date(Date.UTC(year, month, 0)).getUTCDate()).padStart(2, '0')}`
  const [p, c] = await Promise.all([
    supabaseAdmin.from('leave_applications').select('id', { count: 'exact', head: true }).eq('status', 'pending').lte('start_date', end).gte('end_date', start),
    supabaseAdmin.from('leave_applications').select('id', { count: 'exact', head: true }).eq('status', 'approved').eq('cancellation_status', 'requested').lte('start_date', end).gte('end_date', start),
  ])
  return { pending: p.count ?? 0, cancels: c.count ?? 0 }
}

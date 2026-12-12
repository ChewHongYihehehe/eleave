import { supabaseAdmin } from './supabaseAdmin'
import { normalizeWorkWeek, DEFAULT_WORK_WEEK, type WorkWeek } from './leaveRules'
import { parseLocalDate, toLocalDateStr } from './dateUtils'
import { isImported } from './reportData'

// 「我的记录」图片、「本周谁请假」周历图片要的资料。

// ─── 我的记录 ─────────────────────────────────────────────────────────────────

export type RecordRow = {
  start: string
  end: string
  type: string
  days: number
  half: string | null
  status: 'approved' | 'pending' | 'rejected' | 'cancelled' | 'cancel_req'
  note: string
  /** 从 HR Excel 导入:只显示月份 */
  noDate?: boolean
}
export type MyRecords = { name: string; no: number | null; rows: RecordRow[]; total: number }

export async function loadMyRecords(empId: string, limit = 15): Promise<MyRecords | null> {
  const [{ data: emp }, { data, count }] = await Promise.all([
    supabaseAdmin.from('employees').select('full_name, employee_no').eq('id', empId).maybeSingle(),
    supabaseAdmin
      .from('leave_applications')
      .select('leave_type, start_date, end_date, total_days, is_half_day, half_day_period, status, cancellation_status, remarks, cancellation_decision_reason', { count: 'exact' })
      .eq('employee_id', empId)
      .order('start_date', { ascending: false })
      .limit(limit),
  ])
  if (!emp) return null
  const rows: RecordRow[] = (data || []).map((a: any) => {
    const status: RecordRow['status'] =
      a.status === 'approved' && a.cancellation_status === 'requested' ? 'cancel_req' : a.status
    let note = ''
    if (a.status === 'rejected' && a.remarks && !isImported(a.remarks)) note = String(a.remarks)
    else if (a.cancellation_decision_reason) note = `Cancel declined: ${a.cancellation_decision_reason}`
    return {
      start: a.start_date, end: a.end_date, type: a.leave_type, days: Number(a.total_days),
      half: a.is_half_day ? (a.half_day_period === 'pm' ? 'PM' : 'AM') : null, status, note,
      noDate: a.status === 'approved' && isImported(a.remarks),
    }
  })
  return { name: emp.full_name, no: emp.employee_no, rows, total: count ?? rows.length }
}

// ─── 本周谁请假(周历) ─────────────────────────────────────────────────────────

export type WeekCell = { type: string; half: string | null; pending: boolean } | null
export type WeekData = {
  days: { iso: string; dow: number; workday: boolean; holiday: string | null; holidayAll: boolean }[]
  today: string
  people: { name: string; cells: WeekCell[] }[]
}

/** start = 星期一(YYYY-MM-DD) */
export async function loadWeek(startIso: string, todayIso: string): Promise<WeekData> {
  const start = parseLocalDate(startIso)
  const isoDays: string[] = []
  for (let i = 0; i < 7; i++) {
    const d = new Date(start)
    d.setDate(start.getDate() + i)
    isoDays.push(toLocalDateStr(d))
  }
  const s = isoDays[0]
  const e = isoDays[6]

  const [{ data: apps }, { data: hols }, { data: ww }] = await Promise.all([
    supabaseAdmin
      .from('leave_applications')
      .select('employee_id, leave_type, start_date, end_date, is_half_day, half_day_period, status')
      .in('status', ['approved', 'pending'])
      .lte('start_date', e)
      .gte('end_date', s),
    supabaseAdmin.from('public_holidays').select('holiday_date, name, applies_to').eq('is_enabled', true).gte('holiday_date', s).lte('holiday_date', e),
    supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle(),
  ])
  const workWeek: WorkWeek = ww ? normalizeWorkWeek(ww.value) : { ...DEFAULT_WORK_WEEK }

  const holByDate = new Map<string, string>()
  const holAll = new Set<string>()
  for (const h of hols || []) {
    const who = h.applies_to === 'chinese' ? ' (Chinese staff)' : h.applies_to === 'malay' ? ' (Malay staff)' : ''
    holByDate.set(h.holiday_date, holByDate.has(h.holiday_date) ? `${holByDate.get(h.holiday_date)}, ${h.name}${who}` : `${h.name}${who}`)
    if (!h.applies_to || h.applies_to === 'all') holAll.add(h.holiday_date)
  }

  const ids = Array.from(new Set((apps || []).map((a) => a.employee_id)))
  const { data: emps } = ids.length
    ? await supabaseAdmin.from('employees').select('id, full_name').in('id', ids)
    : { data: [] as { id: string; full_name: string }[] }
  const nameOf = new Map((emps || []).map((x) => [x.id, x.full_name]))

  const byEmp = new Map<string, WeekCell[]>()
  for (const a of apps || []) {
    const cells = byEmp.get(a.employee_id) || Array(7).fill(null)
    isoDays.forEach((iso, i) => {
      if (a.start_date <= iso && a.end_date >= iso) {
        cells[i] = { type: a.leave_type, half: a.is_half_day ? (a.half_day_period === 'pm' ? 'PM' : 'AM') : null, pending: a.status === 'pending' }
      }
    })
    byEmp.set(a.employee_id, cells)
  }

  const people = Array.from(byEmp.entries())
    .map(([id, cells]) => ({ name: nameOf.get(id) ?? 'Pekerja', cells }))
    .sort((x, y) => x.name.localeCompare(y.name))

  return {
    days: isoDays.map((iso) => {
      const dow = parseLocalDate(iso).getDay()
      return { iso, dow, workday: (workWeek[dow] ?? 0) > 0, holiday: holByDate.get(iso) ?? null, holidayAll: holAll.has(iso) }
    }),
    today: todayIso,
    people,
  }
}

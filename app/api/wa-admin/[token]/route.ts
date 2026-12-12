import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { verifyAdminLink, resolveTab, type AdminTab } from '@/lib/waAdminLink'
import { recalcAnnualLeaveWith, loadWorkWeekWith } from '@/lib/recalcCore'
import { normalizeWorkWeek } from '@/lib/leaveRules'
import { createEmployee, updateEmployeeField, BAN_FOREVER } from '@/lib/employeeAdmin'
import { loadReportInputs } from '@/lib/waReports'
import { buildYearReport } from '@/lib/reportData'
import { logAudit } from '@/lib/auditLog'
import { malaysiaToday as myToday, toLocalDateStr } from '@/lib/dateUtils'

const malaysiaToday = () => toLocalDateStr(myToday())

// ─────────────────────────────────────────────────────────────────────────────
// WhatsApp 负责人管理页面(/wa/admin/[token])的后端。
// 链接带签名,每次呼叫都重新确认:签名对、没过期、这个人还是启用中的负责人。
//   GET  → 这一页要显示的资料
//   POST → { action, ... } 做修改
// 错误讯息用马来文(页面直接显示)。
// ─────────────────────────────────────────────────────────────────────────────

export const dynamic = 'force-dynamic'

const err = (msg: string, status = 400) => NextResponse.json({ error: msg }, { status })
const ISO = /^\d{4}-\d{2}-\d{2}$/

/** lib/employeeAdmin 的错误是英文(网站共用),这里换成马来文 */
function ms(e: unknown): string {
  const t = String(e || '')
  const map: [RegExp, string][] = [
    [/IC number/, 'No. IC hanya boleh huruf, nombor dan tanda sempang (maks 30).'],
    [/valid WhatsApp number/, 'Sila isi nombor WhatsApp yang betul, cth. 012-345 6789.'],
    [/WhatsApp number is already used/, 'Nombor WhatsApp ini sudah digunakan oleh pekerja lain.'],
    [/Full name and a valid commencement/, 'Sila isi nama dan tarikh mula kerja.'],
    [/Full name is required/, 'Sila isi nama (maks 100 aksara).'],
    [/Staff ID must be a number/, 'No. pekerja mesti nombor sahaja, cth. 003.'],
    [/Staff ID number is already used/, 'No. pekerja ini sudah digunakan.'],
    [/Staff ID and password are required/, 'Pekerja sepenuh masa perlu No. pekerja dan kata laluan.'],
    [/at least \d+ characters/, 'Kata laluan sekurang-kurangnya 8 aksara.'],
    [/at most \d+ characters/, 'Kata laluan terlalu panjang (maks 72 aksara).'],
    [/too easy to guess/, 'Kata laluan terlalu mudah diteka. Sila pilih yang lain.'],
    [/same as your Staff ID/, 'Kata laluan tidak boleh sama dengan No. pekerja.'],
    [/protected/, 'Akaun ini dilindungi dan tidak boleh diubah di sini.'],
    [/Employee not found/, 'Pekerja tidak dijumpai.'],
    [/already been registered|already registered/, 'Log masuk untuk No. pekerja ini sudah wujud.'],
  ]
  for (const [re, m] of map) if (re.test(t)) return m
  return 'Gagal menyimpan. Sila cuba lagi.'
}

async function auth(token: string) {
  const s = await verifyAdminLink(token)
  if (!s.ok) return { res: NextResponse.json({ reason: s.reason }, { status: 410 }) }
  return { kind: s.kind, owner: s.owner }
}

// ─── 读资料 ──────────────────────────────────────────────────────────────────

async function loadHolidays() {
  const { data } = await supabaseAdmin
    .from('public_holidays')
    .select('id, holiday_date, name, is_enabled, applies_to')
    .order('holiday_date', { ascending: true })
  return data ?? []
}

async function loadStaff() {
  const { data } = await supabaseAdmin
    .from('employees')
    .select('id, employee_no, full_name, employment_type, role, date_of_commencement, holiday_group, annual_leave_carry_forward, annual_leave_entitlement_override, whatsapp_phone, is_active, is_owner')
    .order('is_active', { ascending: false })
    .order('full_name', { ascending: true })
  return data ?? []
}

async function loadHours(year: number, month: number) {
  const { data: emps } = await supabaseAdmin
    .from('employees')
    .select('id, full_name, employee_no, pay_basis')
    .eq('employment_type', 'part_time')
    .eq('is_active', true)
    .order('full_name', { ascending: true })
  const { data: rows } = await supabaseAdmin
    .from('monthly_work_hours')
    .select('employee_id, total_hours, notes')
    .eq('year', year)
    .eq('month', month)
  const byEmp = new Map((rows ?? []).map((r) => [r.employee_id as string, r]))
  return (emps ?? []).map((e) => ({
    id: e.id,
    full_name: e.full_name,
    employee_no: e.employee_no,
    hours: Number(byEmp.get(e.id)?.total_hours ?? 0),
    unit: (e.pay_basis === 'daily' ? 'days' : 'hours') as 'days' | 'hours',
  }))
}


// ─── 年终结算 ────────────────────────────────────────────────────────────────
// 12 月:只能预览今年(还会有人请假);1 月起:结算去年,把余额带到今年。
// 结转天数 = min(去年余额, 上限),不会是负数;每个人也可以手动改。

const round1 = (n: number) => Math.round(n * 10) / 10

async function loadCap(): Promise<number | null> {
  const { data } = await supabaseAdmin.from('app_settings').select('value').eq('key', 'carry_forward_max').maybeSingle()
  const v = data?.value
  return typeof v === 'number' && v >= 0 ? v : null
}

async function loadYearEnd() {
  const today = malaysiaToday()
  const ty = Number(today.slice(0, 4))
  const preview = today.slice(5, 7) === '12'
  const year = preview ? ty : ty - 1
  const cap = await loadCap()
  const inputs = await loadReportInputs(year, { includeManagers: true })
  const { data: closed, error: cErr } = await supabaseAdmin
    .from('leave_year_close')
    .select('employee_id, carry_in, carry_out, closed_at')
    .eq('year', year)
  const closedBy = new Map((closed ?? []).map((r) => [r.employee_id as string, r]))
  // 还没结算时,employees 栏位里的结转就是「这一年」的
  const employees = inputs.employees
    .filter((e) => e.is_active && e.employment_type === 'full_time')
    .map((e) => ({ ...e, bf_for_year: closedBy.has(e.id) ? Number(closedBy.get(e.id)!.carry_in) : Number(e.annual_leave_carry_forward) || 0 }))
  const yr = buildYearReport({ ...inputs, employees })
  const rows = yr.fullTime.map((r) => {
    const balance = round1(r.alEntitled + r.bf - r.alApproved)
    const suggested = round1(Math.max(0, cap == null ? balance : Math.min(balance, cap)))
    const c = closedBy.get(r.emp.id)
    return {
      id: r.emp.id, name: r.emp.full_name, no: r.emp.employee_no,
      entitled: round1(r.alEntitled), bf: round1(r.bf), taken: round1(r.alApproved), pending: round1(r.alPending),
      balance, suggested, carry: c ? Number(c.carry_out) : suggested,
    }
  })
  const closedAt = (closed ?? []).map((r) => r.closed_at as string).sort().pop() ?? null
  return { year, canApply: !preview, cap, closedAt, tableMissing: !!cErr, rows }
}

async function payload(kind: AdminTab, req: NextRequest) {
  const today = malaysiaToday()
  if (kind === 'holidays') return { today, holidays: await loadHolidays() }
  if (kind === 'staff') return { today, staff: await loadStaff() }
  if (kind === 'week') return { today, workWeek: await loadWorkWeekWith(supabaseAdmin) }
  if (kind === 'yearend') return { today, yearEnd: await loadYearEnd() }
  const sp = req.nextUrl.searchParams
  const year = Number(sp.get('year')) || Number(today.slice(0, 4))
  const month = Number(sp.get('month')) || Number(today.slice(5, 7))
  return { today, year, month, hours: await loadHours(year, month) }
}

export async function GET(req: NextRequest, { params }: { params: { token: string } }) {
  const a = await auth(params.token)
  if ('res' in a) return a.res
  const kind = resolveTab(a.kind, req.nextUrl.searchParams.get('tab'))
  return NextResponse.json({ kind, all: a.kind === 'all', name: a.owner.full_name, ...(await payload(kind, req)) })
}

// ─── 修改 ────────────────────────────────────────────────────────────────────

async function recalcNote(date: string): Promise<string> {
  const { updated, error } = await recalcAnnualLeaveWith({ kind: 'date', date }, supabaseAdmin)
  if (error) return ` (Kiraan semula cuti gagal: ${error})`
  return updated > 0 ? ` ${updated} permohonan cuti tahunan dikira semula.` : ''
}

export async function POST(req: NextRequest, { params }: { params: { token: string } }) {
  const a = await auth(params.token)
  if ('res' in a) return a.res
  let body: Record<string, unknown>
  try { body = await req.json() } catch { return err('Permintaan tidak sah.') }
  const action = String(body.action || '')
  const kind = resolveTab(a.kind, body.tab)

  // ── 公假 ──
  if (kind === 'holidays') {
    if (action === 'add') {
      const date = String(body.date || '')
      const name = String(body.name || '').trim()
      const applies = body.applies_to === 'chinese' || body.applies_to === 'malay' ? body.applies_to : 'all'
      if (!ISO.test(date)) return err('Sila pilih tarikh.')
      if (!name || name.length > 100) return err('Sila isi nama cuti umum.')
      const { error } = await supabaseAdmin.from('public_holidays').insert({ holiday_date: date, name, applies_to: applies })
      if (error) return err(error.message.includes('duplicate') ? 'Tarikh ini sudah ada cuti umum.' : 'Gagal menambah cuti umum.')
      return NextResponse.json({ ok: true, message: `Cuti umum "${name}" ditambah.${await recalcNote(date)}`, holidays: await loadHolidays() })
    }
    if (action === 'toggle' || action === 'delete') {
      const id = String(body.id || '')
      const { data: h } = await supabaseAdmin.from('public_holidays').select('id, holiday_date, is_enabled, name').eq('id', id).maybeSingle()
      if (!h) return err('Cuti umum tidak dijumpai.', 404)
      const { error } = action === 'toggle'
        ? await supabaseAdmin.from('public_holidays').update({ is_enabled: !h.is_enabled }).eq('id', id)
        : await supabaseAdmin.from('public_holidays').delete().eq('id', id)
      if (error) return err('Gagal menyimpan. Sila cuba lagi.')
      const what = action === 'delete' ? 'dipadam' : h.is_enabled ? 'dimatikan' : 'dihidupkan'
      return NextResponse.json({ ok: true, message: `"${h.name}" ${what}.${await recalcNote(h.holiday_date)}`, holidays: await loadHolidays() })
    }
  }

  // ── 员工 ──
  if (kind === 'staff') {
    if (action === 'create') {
      // 员工编号自动给(目前最大的 + 1);不建登录帐号,所以不需要密码
      const { data: last } = await supabaseAdmin.from('employees').select('employee_no').not('employee_no', 'is', null).order('employee_no', { ascending: false }).limit(1).maybeSingle()
      const nextNo = (Number(last?.employee_no) || 0) + 1
      const input = { ...((body.employee ?? {}) as Record<string, unknown>), staffId: String(nextNo), password: '', noLogin: true }
      const r = await createEmployee(a.owner.id, input)
      if (r.status !== 200) return err(ms(r.body.error), r.status)
      return NextResponse.json({ ok: true, message: 'Pekerja baru ditambah.', staff: await loadStaff() })
    }
    if (action === 'update') {
      const id = String(body.id || '')
      const field = String(body.field || '')
      const value = body.value as string | number | null
      const r = await updateEmployeeField(a.owner.id, { id, field, value })
      if (r.status !== 200) return err(ms(r.body.error), r.status)
      return NextResponse.json({ ok: true, message: 'Disimpan.', staff: await loadStaff() })
    }
    if (action === 'stop') {
      // 和网站 / WhatsApp 一样:先封锁登录账号,再改资料;资料写入失败就还原
      const id = String(body.id || '')
      if (id === a.owner.id) return err('Anda tidak boleh menyahaktifkan akaun sendiri.')
      const { data: t } = await supabaseAdmin.from('employees').select('id, full_name, is_owner, is_active, auth_user_id').eq('id', id).maybeSingle()
      if (!t) return err('Pekerja tidak dijumpai.', 404)
      if (t.is_owner) return err('Akaun ini dilindungi dan tidak boleh diubah di sini.', 403)
      if (!t.is_active) return NextResponse.json({ ok: true, message: 'Tiada perubahan.', staff: await loadStaff() })
      if (t.auth_user_id) {
        const { error } = await supabaseAdmin.auth.admin.updateUserById(t.auth_user_id, { ban_duration: BAN_FOREVER })
        if (error) return err('Gagal menyimpan. Sila cuba lagi.')
      }
      const { error } = await supabaseAdmin.from('employees').update({ is_active: false }).eq('id', id)
      if (error) {
        if (t.auth_user_id) await supabaseAdmin.auth.admin.updateUserById(t.auth_user_id, { ban_duration: 'none' })
        return err('Gagal menyimpan. Sila cuba lagi.')
      }
      await logAudit({ actorId: a.owner.id, action: 'employee.deactivated', targetEmployeeId: id, details: { via: 'whatsapp_admin_page' } })
      return NextResponse.json({ ok: true, message: `${t.full_name} ditandakan berhenti kerja.`, staff: await loadStaff() })
    }
  }

  // ── 兼职工时 ──
  if (kind === 'hours' && action === 'save') {
    const empId = String(body.employee_id || '')
    const year = Number(body.year)
    const month = Number(body.month)
    const hours = body.hours === '' || body.hours == null ? 0 : Number(body.hours)
    if (!(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12)) return err('Bulan tidak sah.')
    if (!Number.isFinite(hours) || hours < 0 || hours > 744) return err('Sila isi jam yang betul (0 – 744).')
    const { data: emp } = await supabaseAdmin.from('employees').select('id, employment_type, pay_basis').eq('id', empId).maybeSingle()
    if (!emp || emp.employment_type !== 'part_time') return err('Pekerja sambilan tidak dijumpai.', 404)
    if (emp.pay_basis === 'daily' && hours > 31) return err('Sila isi hari bekerja yang betul (0 – 31).')
    const { error } = hours <= 0
      ? await supabaseAdmin.from('monthly_work_hours').delete().eq('employee_id', empId).eq('year', year).eq('month', month)
      : await supabaseAdmin.from('monthly_work_hours').upsert({ employee_id: empId, year, month, total_hours: hours }, { onConflict: 'employee_id,year,month' })
    if (error) return err('Gagal menyimpan. Sila cuba lagi.')
    return NextResponse.json({ ok: true, message: 'Disimpan.', hours: await loadHours(year, month) })
  }

  // ── 工作周 ──
  if (kind === 'week' && action === 'save') {
    const ww = normalizeWorkWeek(body.workWeek)
    const { error } = await supabaseAdmin
      .from('app_settings')
      .upsert({ key: 'work_week', value: ww, updated_at: new Date().toISOString() })
    if (error) return err('Gagal menyimpan. Sila cuba lagi.')
    // 和网站一样:只重算还没结束的年假,已经休完的保持原样
    const { updated, error: rErr } = await recalcAnnualLeaveWith({ kind: 'from', fromDate: malaysiaToday() }, supabaseAdmin, ww)
    const note = rErr ? ` (Kiraan semula cuti gagal: ${rErr})` : updated > 0 ? ` ${updated} permohonan cuti tahunan akan datang dikira semula.` : ''
    return NextResponse.json({ ok: true, message: `Hari bekerja disimpan.${note}`, workWeek: ww })
  }

  // ── 年终结算 ──
  if (kind === 'yearend' && action === 'close') {
    const ye = await loadYearEnd()
    if (ye.tableMissing) return err('Jadual rekod tutup tahun belum disediakan. Sila hubungi admin sistem.')
    if (!ye.canApply) return err(`Tahun ${ye.year} hanya boleh ditutup mulai 1 Januari ${ye.year + 1}.`)
    const capRaw = body.cap
    const cap = capRaw === '' || capRaw == null ? null : Number(capRaw)
    if (cap != null && (!Number.isFinite(cap) || cap < 0 || cap > 365)) return err('Had maksimum tidak sah.')
    const given = (body.carry ?? {}) as Record<string, unknown>
    await supabaseAdmin.from('app_settings').upsert({ key: 'carry_forward_max', value: cap, updated_at: new Date().toISOString() })
    const failed: string[] = []
    for (const r of ye.rows) {
      const fallback = Math.max(0, cap == null ? r.balance : Math.min(r.balance, cap))
      const v = given[r.id] === '' || given[r.id] == null ? fallback : Number(given[r.id])
      if (!Number.isFinite(v) || v < 0 || v > 365) return err(`Jumlah dibawa untuk ${r.name} tidak sah.`)
      const carryOut = round1(v)
      const { error: e1 } = await supabaseAdmin.from('leave_year_close').upsert({
        employee_id: r.id, year: ye.year, carry_in: r.bf, entitled: r.entitled, taken: r.taken,
        balance: r.balance, carry_out: carryOut, max_carry: cap, closed_by: a.owner.id, closed_at: new Date().toISOString(),
      })
      if (e1) { failed.push(r.name); continue }
      const { data: before } = await supabaseAdmin.from('employees').select('annual_leave_carry_forward').eq('id', r.id).maybeSingle()
      const { error: e2 } = await supabaseAdmin.from('employees').update({ annual_leave_carry_forward: carryOut }).eq('id', r.id)
      if (e2) { failed.push(r.name); continue }
      await logAudit({
        actorId: a.owner.id, action: 'employee.field_updated', targetEmployeeId: r.id,
        details: { field: 'annual_leave_carry_forward', from: before?.annual_leave_carry_forward ?? null, to: carryOut, via: 'year_close', year: ye.year },
      })
    }
    const fresh = await loadYearEnd()
    if (failed.length) return NextResponse.json({ ok: false, error: `Tidak berjaya untuk: ${failed.join(', ')}. Yang lain sudah disimpan.`, yearEnd: fresh })
    return NextResponse.json({ ok: true, message: `Tahun ${ye.year} ditutup. Baki dibawa ke ${ye.year + 1} untuk ${ye.rows.length} pekerja.`, yearEnd: fresh })
  }

  return err('Tindakan tidak sah.')
}

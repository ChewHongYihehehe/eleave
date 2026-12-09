import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { verifyAdminLink, type AdminKind } from '@/lib/waAdminLink'
import { recalcAnnualLeaveWith, loadWorkWeekWith } from '@/lib/recalcCore'
import { normalizeWorkWeek } from '@/lib/leaveRules'
import { createEmployee, updateEmployeeField } from '@/lib/employeeAdmin'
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
    .select('id, full_name, employee_no')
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
  }))
}

async function payload(kind: AdminKind, req: NextRequest) {
  const today = malaysiaToday()
  if (kind === 'holidays') return { today, holidays: await loadHolidays() }
  if (kind === 'staff') return { today, staff: await loadStaff() }
  if (kind === 'week') return { today, workWeek: await loadWorkWeekWith(supabaseAdmin) }
  const sp = req.nextUrl.searchParams
  const year = Number(sp.get('year')) || Number(today.slice(0, 4))
  const month = Number(sp.get('month')) || Number(today.slice(5, 7))
  return { today, year, month, hours: await loadHours(year, month) }
}

export async function GET(req: NextRequest, { params }: { params: { token: string } }) {
  const a = await auth(params.token)
  if ('res' in a) return a.res
  return NextResponse.json({ kind: a.kind, name: a.owner.full_name, ...(await payload(a.kind, req)) })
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

  // ── 公假 ──
  if (a.kind === 'holidays') {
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
  if (a.kind === 'staff') {
    if (action === 'create') {
      const r = await createEmployee(a.owner.id, (body.employee ?? {}) as Record<string, unknown>)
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
  }

  // ── 兼职工时 ──
  if (a.kind === 'hours' && action === 'save') {
    const empId = String(body.employee_id || '')
    const year = Number(body.year)
    const month = Number(body.month)
    const hours = body.hours === '' || body.hours == null ? 0 : Number(body.hours)
    if (!(year >= 2000 && year <= 2100) || !(month >= 1 && month <= 12)) return err('Bulan tidak sah.')
    if (!Number.isFinite(hours) || hours < 0 || hours > 744) return err('Sila isi jam yang betul (0 – 744).')
    const { data: emp } = await supabaseAdmin.from('employees').select('id, employment_type').eq('id', empId).maybeSingle()
    if (!emp || emp.employment_type !== 'part_time') return err('Pekerja sambilan tidak dijumpai.', 404)
    const { error } = hours <= 0
      ? await supabaseAdmin.from('monthly_work_hours').delete().eq('employee_id', empId).eq('year', year).eq('month', month)
      : await supabaseAdmin.from('monthly_work_hours').upsert({ employee_id: empId, year, month, total_hours: hours }, { onConflict: 'employee_id,year,month' })
    if (error) return err('Gagal menyimpan. Sila cuba lagi.')
    return NextResponse.json({ ok: true, message: 'Disimpan.', hours: await loadHours(year, month) })
  }

  // ── 工作周 ──
  if (a.kind === 'week' && action === 'save') {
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

  return err('Tindakan tidak sah.')
}

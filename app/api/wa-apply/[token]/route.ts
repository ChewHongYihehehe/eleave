import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { loadApplyLink, markApplyLinkUsed } from '@/lib/waApplyLink'
import { submitLeave, LEAVE_TYPES, type ActorEmployee } from '@/lib/leaveSubmit'
import { malaysiaToday, toLocalDateStr } from '@/lib/dateUtils'
import { fmtDays, fmtRange } from '@/lib/notify'
import { DEFAULT_WORK_WEEK, daysInYear, getEntitlementForYear, normalizeWorkWeek, type WorkWeek } from '@/lib/leaveRules'
import { holidaysForGroup } from '@/lib/holidays'
import { MC_ALLOWED_TYPES, MC_MAX_FILE_SIZE } from '@/lib/mcAttachments'
import { waSendText } from '@/lib/whatsapp'

// WhatsApp 请假表格(/wa/apply/[token])背后的 API。
// 不用登录:token 就是身份(见 lib/waApplyLink.ts)。真正的检查都在 submitLeave,和网站一样。
// 余额 / 公假 / 工作周的算法和网站 useLeaveData 一样,所以页面显示的数字和网站一致。

export const dynamic = 'force-dynamic'

const COMPANY_WA = (process.env.WHATSAPP_DISPLAY_NUMBER || '601160691693').replace(/\D/g, '')
const BALANCE_TYPES = ['annual', 'medical', 'maternity', 'paternity'] as const
type L = 'ms' | 'en' | 'zh'
const pick = (lang: L, ms: string, en: string, zh: string) => (lang === 'zh' ? zh : lang === 'en' ? en : ms)
const langOf = (v: unknown): L => (v === 'en' || v === 'zh' ? v : 'ms')

async function loadContext(emp: ActorEmployee) {
  const year = malaysiaToday().getFullYear()
  const [{ data: holidays }, { data: ww }, { data: apps }] = await Promise.all([
    supabaseAdmin.from('public_holidays').select('holiday_date, applies_to').eq('is_enabled', true),
    supabaseAdmin.from('app_settings').select('value').eq('key', 'work_week').maybeSingle(),
    supabaseAdmin
      .from('leave_applications')
      .select('leave_type, start_date, end_date, total_days, status, is_half_day, half_day_period')
      .eq('employee_id', emp.id)
      .in('status', ['approved', 'pending'])
      .lte('start_date', `${year}-12-31`)
      .gte('end_date', `${year}-01-01`),
  ])
  const holidayDates = holidaysForGroup(holidays || [], emp.holiday_group).map((h) => h.holiday_date)
  const workWeek: WorkWeek = ww ? normalizeWorkWeek(ww.value) : { ...DEFAULT_WORK_WEEK }
  const used: Record<string, number> = {}
  const pending: Record<string, number> = {}
  for (const a of apps || []) {
    const d = daysInYear(a as any, year, holidayDates, workWeek)
    const bucket = a.status === 'approved' ? used : pending
    bucket[a.leave_type] = (bucket[a.leave_type] || 0) + d
  }
  const balances = BALANCE_TYPES.map((type) => {
    const base = getEntitlementForYear(emp as any, type, year) ?? 0
    const carry = type === 'annual' ? Number(emp.annual_leave_carry_forward) || 0 : 0
    const total = base + carry
    return { type, total, remaining: Math.max(0, total - (used[type] || 0) - (pending[type] || 0)) }
  }).filter((b) => b.total > 0)
  return { holidayDates, workWeek, balances }
}

/** submitLeave 的错误是英文(网站共用),这里换成马来文 */
function toMalay(err: string | undefined): string {
  if (!err) return 'Gagal menghantar. Sila cuba lagi.'
  const m = err.match(/^Insufficient .* balance for (\d{4})\. You have ([\d.]+) day\(s\) left, but this request uses ([\d.]+) day/)
  if (m) return `Baki cuti tidak mencukupi untuk ${m[1]}. Baki anda ${m[2]} hari, tetapi permohonan ini ${m[3]} hari.`
  const r = err.match(/^Not enough .* balance for (\d{4}): (.+) has ([\d.]+) day\(s\) left but this uses ([\d.]+)/)
  if (r) return `Baki ${r[2]} tidak mencukupi untuk ${r[1]}: tinggal ${r[3]} hari, tetapi ini ${r[4]} hari. Hari lebihan boleh direkod sebagai Cuti Tanpa Gaji.`
  const ov = err.match(/^(.+) already has a leave application that overlaps/)
  if (ov) return `${ov[1]} sudah ada cuti pada tarikh ini.`
  const map: [RegExp, string][] = [
    [/overlaps with an existing/, 'Tarikh ini bertindih dengan permohonan cuti yang sedia ada.'],
    [/no working days/, 'Tarikh yang dipilih tiada hari bekerja (hujung minggu / cuti umum tidak dikira).'],
    [/date in the past/, 'Tidak boleh memohon untuk tarikh yang sudah lepas.'],
    [/End date cannot be before/, 'Tarikh akhir tidak boleh sebelum tarikh mula.'],
    [/choose AM or PM/, 'Sila pilih pagi atau petang untuk separuh hari.'],
    [/choose valid dates/, 'Sila pilih tarikh yang betul.'],
    [/Invalid leave type/, 'Jenis cuti tidak sah.'],
    [/MC attachment can only/, 'MC hanya boleh dilampirkan untuk cuti sakit.'],
    [/deactivated|part-time|Part-time|protected|Not authorized|not found/, 'Akaun anda tidak boleh memohon cuti di sini. Sila hubungi majikan.'],
  ]
  for (const [re, ms] of map) if (re.test(err)) return ms
  return 'Gagal menghantar. Sila cuba lagi.'
}

export async function GET(_req: NextRequest, { params }: { params: { token: string } }) {
  const state = await loadApplyLink(params.token)
  if (!state.ok) return NextResponse.json({ reason: state.reason, companyWa: COMPANY_WA }, { status: 410 })
  const emp = state.employee
  const ctx = await loadContext(emp)
  // 经理可以替员工登记(主要是 MC):给他员工名单
  let staff: { id: string; name: string }[] | undefined
  if (emp.role === 'manager') {
    const { data } = await supabaseAdmin
      .from('employees')
      .select('id, full_name, is_owner')
      .eq('is_active', true)
      .eq('employment_type', 'full_time')
      .order('full_name', { ascending: true })
    staff = (data || []).filter((e) => e.id !== emp.id && !e.is_owner).map((e) => ({ id: e.id as string, name: e.full_name as string }))
  }
  return NextResponse.json({
    name: emp.full_name,
    today: toLocalDateStr(malaysiaToday()),
    companyWa: COMPANY_WA,
    ...ctx,
    staff,
  })
}

// 表单用 multipart/form-data 送出(因为可能附 MC 文件)
export async function POST(req: NextRequest, { params }: { params: { token: string } }) {
  const state = await loadApplyLink(params.token)
  if (!state.ok) return NextResponse.json({ reason: state.reason }, { status: 410 })
  const emp = state.employee

  let form: FormData
  try {
    form = await req.formData()
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  }
  const lang = langOf(form.get('lang'))
  const leaveType = String(form.get('leave_type') ?? '')
  const start = String(form.get('start_date') ?? '')
  const end = String(form.get('end_date') ?? '') || start
  const isHalfDay = form.get('is_half_day') === 'true'
  const period = form.get('half_day_period') === 'pm' ? 'pm' : 'am'
  const reason = String(form.get('reason') ?? '').trim().slice(0, 300)
  // 经理替员工登记:employee_id = 那位员工(submitLeave 会再检查是不是经理)
  const forIdRaw = String(form.get('employee_id') ?? '').trim()
  const forId = forIdRaw && forIdRaw !== emp.id && /^[0-9a-f-]{36}$/.test(forIdRaw) ? forIdRaw : null
  if (forId && emp.role !== 'manager') return NextResponse.json({ error: 'Akaun anda tidak boleh merekod cuti untuk orang lain.' }, { status: 403 })
  if (!LEAVE_TYPES.includes(leaveType)) {
    return NextResponse.json({ error: pick(lang, 'Sila pilih jenis cuti.', 'Please choose a leave type.', '请选择假期类型。') }, { status: 400 })
  }

  // MC 文件(选填,只有病假)— 用服务器权限上传到同一个 bucket、同样的路径规则
  let mcAttachmentPath: string | undefined
  const file = form.get('mc')
  if (leaveType === 'medical' && file && typeof file !== 'string' && file.size > 0) {
    if (file.size > MC_MAX_FILE_SIZE) {
      return NextResponse.json({ error: pick(lang, 'Fail terlalu besar (maks 5MB).', 'File is too large (max 5MB).', '文件太大(最大 5MB)。') }, { status: 400 })
    }
    if (file.type && !MC_ALLOWED_TYPES.includes(file.type)) {
      return NextResponse.json({ error: pick(lang, 'Sila muat naik gambar (JPG/PNG/HEIC) atau PDF.', 'Please upload a photo (JPG/PNG/HEIC) or a PDF.', '请上传照片(JPG/PNG/HEIC)或 PDF。') }, { status: 400 })
    }
    const safeName = (file.name || 'mc').replace(/[^a-zA-Z0-9.\-_]/g, '_').slice(-80)
    const path = `${forId ?? emp.id}/${Date.now()}_${safeName}`
    const { error } = await supabaseAdmin.storage
      .from('mc-attachments')
      .upload(path, Buffer.from(await file.arrayBuffer()), { contentType: file.type || undefined, upsert: false })
    if (error) {
      return NextResponse.json({ error: `${pick(lang, 'Tidak dapat memuat naik fail MC', 'Could not upload the MC file', '无法上传 MC 文件')}: ${error.message}` }, { status: 500 })
    }
    mcAttachmentPath = path
  }

  const result = await submitLeave(emp, {
    leave_type: leaveType,
    start_date: start,
    end_date: isHalfDay ? start : end,
    is_half_day: isHalfDay,
    half_day_period: isHalfDay ? period : null,
    reason,
    mcAttachmentPath,
    ...(forId ? { employeeId: forId } : {}),
  })
  if (result.status !== 200) {
    return NextResponse.json({ error: toMalay(result.body?.error) }, { status: result.status })
  }

  await markApplyLinkUsed(params.token)
  const app = result.body.application as { start_date: string; end_date: string; total_days: number; is_half_day: boolean; half_day_period: string | null }
  const typeName: Record<string, [string, string, string]> = {
    annual: ['Cuti Tahunan', 'Annual Leave', '年假'],
    medical: ['Cuti Sakit (MC)', 'Medical Leave (MC)', '病假 (MC)'],
    unpaid: ['Cuti Tanpa Gaji', 'Unpaid Leave', '无薪假'],
    maternity: ['Cuti Bersalin', 'Maternity Leave', '产假'],
    paternity: ['Cuti Paterniti', 'Paternity Leave', '陪产假'],
    replacement: ['Cuti Ganti', 'Replacement Leave', '补假'],
  }
  const tn = typeName[leaveType] ?? [leaveType, leaveType, leaveType]
  const summary = `${pick(lang, ...tn)}, ${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
  if (forId) {
    const { data: t } = await supabaseAdmin.from('employees').select('full_name').eq('id', forId).maybeSingle()
    const who = t?.full_name ?? ''
    const hasMc = !!(result.body.application as { mc_attachment_path?: string | null }).mc_attachment_path
    if (emp.whatsapp_phone) {
      await waSendText(emp.whatsapp_phone, `✅ Direkodkan untuk ${who}\n${summary}\nStatus: diluluskan${leaveType === 'medical' ? `\nMC: ${hasMc ? 'sudah dilampirkan' : 'belum ada — pekerja boleh hantar gambar MC kepada E-Leave'}` : ''}`)
    }
    return NextResponse.json({ ok: true, summary: `${who} · ${summary}`, recorded: true, companyWa: COMPANY_WA })
  }
  if (emp.whatsapp_phone) {
    await waSendText(
      emp.whatsapp_phone,
      pick(
        lang,
        `✅ Permohonan dihantar\n${summary}${reason ? `\nSebab: ${reason}` : ''}\n\nMenunggu kelulusan pengurus. Anda akan dimaklumkan melalui WhatsApp.`,
        `✅ Request submitted\n${summary}${reason ? `\nReason: ${reason}` : ''}\n\nWaiting for your manager. You will get a WhatsApp when it is decided.`,
        `✅ 申请已提交\n${summary}${reason ? `\n事由:${reason}` : ''}\n\n等待负责人审批,结果会通过 WhatsApp 通知你。`
      )
    )
  }
  return NextResponse.json({ ok: true, summary, companyWa: COMPANY_WA })
}

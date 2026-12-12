import { supabaseAdmin } from './supabaseAdmin'
import { logAudit } from './auditLog'
import { checkPassword } from './passwordPolicy'
import { normalizeWhatsAppPhone } from './whatsapp'

// ─────────────────────────────────────────────────────────────────────────────
// 新增员工 / 改员工资料的规则(只在这里定义一次)。
// 网站 /api/employees 和 WhatsApp 负责人管理页面(/api/wa-admin)都用这里。
// 呼叫前要先确认对方是负责人;actorId = 做这件事的人(写审计日志用)。
// ─────────────────────────────────────────────────────────────────────────────

type Res = { status: number; body: Record<string, unknown> }
const res = (body: Record<string, unknown>, init?: { status?: number }): Res => ({ status: init?.status ?? 200, body })

const INTERNAL_EMAIL_DOMAIN = 'purewaternature.local'
// 停用 = 把登录账号封禁约 100 年;启用 = 解除封禁
export const BAN_FOREVER = '876000h'

// IC / 护照号码:可以不填;填了就去掉前后空格,长度和字符做个基本检查(马来西亚 IC 是 000000-00-0000)
export function cleanIc(v: unknown): { value: string | null; error?: string } {
  const t = v == null ? '' : String(v).trim()
  if (!t) return { value: null }
  if (t.length > 30 || !/^[0-9A-Za-z\- ]+$/.test(t)) return { value: null, error: 'IC number can only contain letters, digits and dashes (max 30 characters).' }
  return { value: t }
}

export function friendlyDbError(message: string): string {
  if (message.includes('employees_employee_no_unique')) {
    return 'This Staff ID number is already used by another employee.'
  }
  if (message.includes('employees_whatsapp_phone_unique')) {
    return 'This WhatsApp number is already used by another employee.'
  }
  return message
}


export async function createEmployee(actorId: string, body: Record<string, unknown>): Promise<Res> {
  void actorId
  const full_name = String(body.full_name ?? '').trim()
  const date_of_commencement = String(body.date_of_commencement ?? '')
  // 'daily' = 日薪兼职(记工作天数),在资料库里一样是 part_time,另外标 pay_basis
  const employment_type = body.employment_type === 'part_time' || body.employment_type === 'daily' ? 'part_time' : 'full_time'
  const pay_basis = body.employment_type === 'daily' ? 'daily' : 'hourly'
  const staffIdRaw = body.staffId == null ? '' : String(body.staffId).trim()
  const password = body.password == null ? '' : String(body.password)
  // 公假组别:华人 / 马来(决定哪些公假算他的假期);没填就当华人
  const holiday_group = body.holiday_group === 'malay' ? 'malay' : 'chinese'
  const ic = cleanIc(body.ic_number)
  if (ic.error) return res({ error: ic.error }, { status: 400 })
  // 没填就不写这个栏位,这样还没跑 IC 的 SQL 补丁时,新增员工照常能用
  const icFields = ic.value ? { ic_number: ic.value } : {}
  // WhatsApp 号码同理:可以不填;填了就整理成 60123456789 格式
  const waRaw = body.whatsapp_phone == null ? '' : String(body.whatsapp_phone).trim()
  const wa = waRaw ? normalizeWhatsAppPhone(waRaw) : null
  if (waRaw && !wa) return res({ error: 'Please enter a valid WhatsApp number, e.g. 012-345 6789.' }, { status: 400 })
  if (wa) (icFields as Record<string, string>).whatsapp_phone = wa

  if (!full_name || !/^\d{4}-\d{2}-\d{2}$/.test(date_of_commencement)) {
    return res({ error: 'Full name and a valid commencement date are required' }, { status: 400 })
  }

  // Staff ID 会存进 employees.employee_no(整数栏位),所以必须是纯数字。
  // (以前允许填 "PT001" 之类的字母,会变成 NaN 写入失败。)
  let employeeNo: number | null = null
  if (staffIdRaw) {
    if (!/^\d{1,9}$/.test(staffIdRaw)) {
      return res({ error: 'Staff ID must be a number (digits only), e.g. 003' }, { status: 400 })
    }
    employeeNo = Number(staffIdRaw)
  }

  // 同一个数字不能重复(001 和 1 会算成同一个)。数据库有唯一索引兜底,这里先给出友善提示。
  if (employeeNo !== null) {
    const { data: dup } = await supabaseAdmin
      .from('employees').select('id').eq('employee_no', employeeNo).maybeSingle()
    if (dup) {
      return res({ error: 'This Staff ID number is already used by another employee.' }, { status: 400 })
    }
  }

  // ─── 不建登录帐号:兼职,或从 WhatsApp Tetapan 新增(员工只用 WhatsApp,不需要网站帐号和密码) ───
  const noLogin = employment_type === 'part_time' || body.noLogin === true
  if (noLogin) {
    const { data: employee, error: empError } = await supabaseAdmin
      .from('employees')
      .insert({
        // auth_user_id intentionally omitted (NULL) — no Supabase login account
        employee_no: employeeNo,
        full_name,
        date_of_commencement,
        employment_type,
        pay_basis,
        role: employment_type === 'part_time' ? 'staff' : body.role === 'manager' ? 'manager' : 'staff', // 兼职一律是 staff
        holiday_group,
        ...icFields,
      })
      .select()
      .single()

    if (empError) {
      return res({ error: friendlyDbError(empError.message) }, { status: 400 })
    }
    return res({ employee, partTime: employment_type === 'part_time' })
  }

  // ─── Full-time: create a Supabase auth login account ────────────────────
  if (employeeNo === null || !password) {
    return res({ error: 'Staff ID and password are required for full-time employees' }, { status: 400 })
  }
  const passwordProblem = checkPassword(password, { staffId: employeeNo })
  if (passwordProblem) {
    return res({ error: passwordProblem }, { status: 400 })
  }
  const role = body.role === 'manager' ? 'manager' : 'staff'

  // 登录邮箱用管理员输入的原样数字(如 "003");上面已经保证 003 和 3 不能同时存在。
  const email = `${staffIdRaw.toLowerCase()}@${INTERNAL_EMAIL_DOMAIN}`

  const { data: authUser, error: authError } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  })

  if (authError || !authUser.user) {
    return res({ error: authError?.message || 'Could not create login' }, { status: 400 })
  }

  const { data: employee, error: empError } = await supabaseAdmin
    .from('employees')
    .insert({
      auth_user_id: authUser.user.id,
      employee_no: employeeNo,
      full_name,
      date_of_commencement,
      employment_type: 'full_time',
      role,
      holiday_group,
      ...icFields,
      // 初始密码是负责人设的,员工第一次登录必须自己换一个(见 middleware.ts / /change-password)
      must_change_password: true,
    })
    .select()
    .single()

  if (empError) {
    // Roll back the login account so we don't leave an orphaned auth user.
    const { error: delError } = await supabaseAdmin.auth.admin.deleteUser(authUser.user.id)
    const orphanNote = delError
      ? ` (Warning: the login account ${email} could not be removed automatically — delete it in Supabase → Authentication → Users.)`
      : ''
    return res({ error: friendlyDbError(empError.message) + orphanNote }, { status: 400 })
  }

  return res({ employee, staffId: staffIdRaw, email })
}

export async function updateEmployeeField(actorId: string, body: { id: string; field: string; value?: string | number | null }): Promise<Res> {

    const EDITABLE_FIELDS = ['full_name', 'date_of_commencement', 'annual_leave_carry_forward', 'annual_leave_entitlement_override', 'role', 'holiday_group', 'ic_number', 'whatsapp_phone']
    if (!EDITABLE_FIELDS.includes(body.field)) {
      return res({ error: 'That field cannot be edited this way.' }, { status: 400 })
    }
    if (body.field === 'full_name') {
      const n = body.value == null ? '' : String(body.value).trim()
      if (!n || n.length > 100) return res({ error: 'Full name is required (max 100 characters).' }, { status: 400 })
      body.value = n
    }
    if (body.field === 'holiday_group' && body.value !== 'chinese' && body.value !== 'malay') {
      return res({ error: 'Holiday group must be chinese or malay.' }, { status: 400 })
    }
    if (body.field === 'ic_number') {
      const ic = cleanIc(body.value)
      if (ic.error) return res({ error: ic.error }, { status: 400 })
      body.value = ic.value as unknown as string
    }
    if (body.field === 'whatsapp_phone') {
      const raw = body.value == null ? '' : String(body.value).trim()
      const wa = raw ? normalizeWhatsAppPhone(raw) : null
      if (raw && !wa) return res({ error: 'Please enter a valid WhatsApp number, e.g. 012-345 6789.' }, { status: 400 })
      body.value = wa as unknown as string
    }
    const { data: before } = await supabaseAdmin
      .from('employees')
      .select('full_name, date_of_commencement, annual_leave_carry_forward, annual_leave_entitlement_override, role, holiday_group, is_owner')
      .eq('id', body.id)
      .maybeSingle()
    if (!before) {
      return res({ error: 'Employee not found' }, { status: 404 })
    }
    if (before.is_owner) {
      return res({ error: 'This account is protected and can only be changed in Supabase.' }, { status: 403 })
    }
    const { error: updError } = await supabaseAdmin
      .from('employees')
      .update({ [body.field]: body.value })
      .eq('id', body.id)
    if (updError) {
      return res({ error: friendlyDbError(updError.message) }, { status: 400 })
    }
    const fromValue = (before as unknown as Record<string, unknown>)[body.field]
    if (fromValue !== body.value) {
      await logAudit({
        actorId: actorId,
        action: 'employee.field_updated',
        targetEmployeeId: body.id,
        // IC、电话是个人资料:审计日志只记"改过",不记内容
        details: body.field === 'ic_number' || body.field === 'whatsapp_phone' ? { field: body.field } : { field: body.field, from: fromValue, to: body.value },
      })
    }
    return res({ ok: true })
}

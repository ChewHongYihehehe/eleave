import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { logAudit } from '@/lib/auditLog'
import { checkPassword } from '@/lib/passwordPolicy'
import { createEmployee, updateEmployeeField, BAN_FOREVER } from '@/lib/employeeAdmin'

// Confirms the request came from a logged-in, ACTIVE manager.
// Uses supabaseAdmin for both the JWT check and the role lookup so that RLS
// on the employees table doesn't interfere (the admin client bypasses RLS).
async function requireManager(request: NextRequest) {
  const authHeader = request.headers.get('authorization')
  if (!authHeader) return null

  const token = authHeader.replace(/^Bearer\s+/i, '')

  const { data: { user } } = await supabaseAdmin.auth.getUser(token)
  if (!user) return null

  const { data: me } = await supabaseAdmin
    .from('employees')
    .select('id, role, is_active')
    .eq('auth_user_id', user.id)
    .maybeSingle()

  if (!me || me.role !== 'manager' || me.is_active === false) return null
  return { user, employeeId: me.id as string }
}

export async function POST(request: NextRequest) {
  const manager = await requireManager(request)
  if (!manager) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const r = await createEmployee(manager.employeeId, body)
  return NextResponse.json(r.body, { status: r.status })
}

// 启用 / 停用员工:同时更新 employees.is_active 和登录账号的封禁状态,
// 这样停用的人真的登录不了(以前只是改了一个栏位,账号照常能登录)。
export async function PATCH(request: NextRequest) {
  const manager = await requireManager(request)
  if (!manager) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
  }

  let body: { id?: string; is_active?: boolean; field?: string; value?: string | number }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }
  if (!body.id) {
    return NextResponse.json({ error: 'id is required' }, { status: 400 })
  }

  // ── 模式一:改单一栏位(日期/结转天数/职级,从 /manage 的表格 onBlur 过来)──
  // 挪到服务器处理,是为了能记一笔「谁、把什么从多少改成多少」的审计日志。
  if (typeof body.field === 'string') {
    const r = await updateEmployeeField(manager.employeeId, { id: body.id, field: body.field, value: body.value })
    return NextResponse.json(r.body, { status: r.status })
  }

  // ── 模式二:启用 / 停用(要同时处理登录账号封禁,原本就有)──
  if (typeof body.is_active !== 'boolean') {
    return NextResponse.json({ error: 'id and is_active (or id, field and value) are required' }, { status: 400 })
  }
  if (body.id === manager.employeeId && body.is_active === false) {
    return NextResponse.json({ error: 'You cannot deactivate your own account.' }, { status: 400 })
  }

  const { data: target } = await supabaseAdmin
    .from('employees')
    .select('id, auth_user_id, is_active, is_owner')
    .eq('id', body.id)
    .maybeSingle()
  if (!target) {
    return NextResponse.json({ error: 'Employee not found' }, { status: 404 })
  }
  if (target.is_owner) {
    return NextResponse.json({ error: 'This account is protected and can only be changed in Supabase.' }, { status: 403 })
  }

  // 先改登录账号,再改资料;资料写入失败就把封禁状态还原,避免两边不一致。
  if (target.auth_user_id) {
    const { error: banError } = await supabaseAdmin.auth.admin.updateUserById(target.auth_user_id, {
      ban_duration: body.is_active ? 'none' : BAN_FOREVER,
    })
    if (banError) {
      return NextResponse.json({ error: `Could not update login account: ${banError.message}` }, { status: 400 })
    }
  }

  const { error: updError } = await supabaseAdmin
    .from('employees')
    .update({ is_active: body.is_active })
    .eq('id', body.id)

  if (updError) {
    if (target.auth_user_id) {
      await supabaseAdmin.auth.admin.updateUserById(target.auth_user_id, {
        ban_duration: target.is_active === false ? BAN_FOREVER : 'none',
      })
    }
    return NextResponse.json({ error: updError.message }, { status: 400 })
  }

  await logAudit({
    actorId: manager.employeeId,
    action: body.is_active ? 'employee.activated' : 'employee.deactivated',
    targetEmployeeId: body.id,
  })

  return NextResponse.json({ ok: true })
}

// 重置员工登录密码:负责人输入新密码,直接覆盖旧密码。
// 兼职员工没有登录账号,所以不能重置。
export async function PUT(request: NextRequest) {
  const manager = await requireManager(request)
  if (!manager) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
  }

  let body: { id?: string; password?: string }
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const newPassword = body.password == null ? '' : String(body.password)
  if (!body.id) {
    return NextResponse.json({ error: 'Employee id is required' }, { status: 400 })
  }

  const { data: target } = await supabaseAdmin
    .from('employees')
    .select('id, auth_user_id, is_owner, employee_no')
    .eq('id', body.id)
    .maybeSingle()
  if (!target) {
    return NextResponse.json({ error: 'Employee not found' }, { status: 404 })
  }
  if (target.is_owner) {
    return NextResponse.json({ error: 'This account is protected and can only be changed in Supabase.' }, { status: 403 })
  }
  if (!target.auth_user_id) {
    return NextResponse.json({ error: 'This employee has no login account (part-time), so there is no password to reset.' }, { status: 400 })
  }
  const passwordProblem = checkPassword(newPassword, { staffId: target.employee_no })
  if (passwordProblem) {
    return NextResponse.json({ error: passwordProblem }, { status: 400 })
  }

  const { error: pwError } = await supabaseAdmin.auth.admin.updateUserById(target.auth_user_id, {
    password: newPassword,
  })
  if (pwError) {
    return NextResponse.json({ error: `Could not reset password: ${pwError.message}` }, { status: 400 })
  }

  // 密码是负责人设的 → 员工下次登录必须自己换掉
  await supabaseAdmin.from('employees').update({ must_change_password: true }).eq('id', body.id)

  await logAudit({
    actorId: manager.employeeId,
    action: 'employee.password_reset',
    targetEmployeeId: body.id,
  })

  return NextResponse.json({ ok: true })
}

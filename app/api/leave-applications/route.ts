import { NextRequest, NextResponse } from 'next/server'
import { supabaseAdmin } from '@/lib/supabaseAdmin'
import { submitLeave, ACTOR_COLUMNS, type ActorEmployee } from '@/lib/leaveSubmit'

// ─────────────────────────────────────────────────────────────────────────────
// 新增请假申请 —— 网站唯一能写入 leave_applications 的入口。
// 真正的检查和写入在 lib/leaveSubmit.ts(WhatsApp 请假也用同一份)。
//
// 两种模式,由 body 有没有带 employeeId 决定:
//   · 不带 employeeId → "自己申请":actor 就是申请人,状态 pending,不能选过去的日期
//   · 带 employeeId   → "负责人代员工登记"(例如事后补交 MC):actor 必须是启用中的负责人,
//                        状态直接是 approved,可以选过去的日期
// ─────────────────────────────────────────────────────────────────────────────

async function getActor(request: NextRequest): Promise<ActorEmployee | null> {
  const authHeader = request.headers.get('authorization')
  if (!authHeader) return null
  const token = authHeader.replace(/^Bearer\s+/i, '')

  const { data: { user } } = await supabaseAdmin.auth.getUser(token)
  if (!user) return null

  const { data: emp } = await supabaseAdmin
    .from('employees')
    .select(ACTOR_COLUMNS)
    .eq('auth_user_id', user.id)
    .maybeSingle()

  if (!emp || emp.is_active === false) return null
  return emp as ActorEmployee
}

export async function POST(request: NextRequest) {
  const actor = await getActor(request)
  if (!actor) {
    return NextResponse.json({ error: 'Not authorized' }, { status: 403 })
  }

  let body: Record<string, unknown>
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const result = await submitLeave(actor, body)
  return NextResponse.json(result.body, { status: result.status })
}

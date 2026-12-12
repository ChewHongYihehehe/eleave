import { supabaseAdmin } from './supabaseAdmin'
import {
  calculateLeaveDays,
  calculateWorkingDays,
  countsWorkingDays,
  daysInYear,
  getEntitlementForYear,
  yearsSpanned,
  normalizeWorkWeek,
  LEAVE_TYPE_LABELS,
  type LeaveSpan,
} from './leaveRules'
import { malaysiaToday, toLocalDateStr } from './dateUtils'
import { logAudit } from './auditLog'
import { holidayDatesForGroup } from './holidays'
import { esc, fmtDays, fmtRange, notifyEmployee, notifyManagers } from './notify'
import { jenis } from './waText'
import { WA_TEMPLATES } from './whatsapp'


// ─────────────────────────────────────────────────────────────────────────────
// 新增请假申请的核心逻辑(从 /api/leave-applications 搬出来,网站和 WhatsApp 共用,
// 所以额度、重叠、过去日期这些检查只有一份,两边结果一定一样)。
// 回传 { status, body }:status 200 = 成功,body.application 是新的申请;
// 其他 status 时 body.error 是给用户看的错误文字。
// ─────────────────────────────────────────────────────────────────────────────

export const LEAVE_TYPES = ['annual', 'medical', 'unpaid', 'maternity', 'paternity', 'replacement']

export type ActorEmployee = {
  id: string
  role: string
  is_active: boolean
  employment_type: string
  date_of_commencement: string
  annual_leave_carry_forward: number
  annual_leave_entitlement_override: number | null
  full_name: string
  holiday_group: string | null
}

export const ACTOR_COLUMNS =
  'id, role, is_active, employment_type, date_of_commencement, annual_leave_carry_forward, annual_leave_entitlement_override, full_name, holiday_group'

type Result = { status: number; body: any }
const res = (body: any, init?: { status?: number }): Result => ({ status: init?.status ?? 200, body })

export async function submitLeave(actor: ActorEmployee, body: Record<string, unknown>): Promise<Result> {
  const requestedEmployeeId = body.employeeId == null ? null : String(body.employeeId)
  const isRecordMode = requestedEmployeeId !== null && requestedEmployeeId !== actor.id

  // 只有负责人能替别人登记;普通员工只能替自己提交(employeeId 留空,或等于自己的 id)
  if (isRecordMode && actor.role !== 'manager') {
    return res({ error: 'Not authorized' }, { status: 403 })
  }

  // 目标员工的资料(申请要用哪一份年资 / 结转天数来算额度)
  let target: {
    id: string
    date_of_commencement: string
    annual_leave_carry_forward: number
    annual_leave_entitlement_override: number | null
    employment_type: string
    is_active: boolean
    full_name: string
    holiday_group: string | null
  }

  if (isRecordMode) {
    const { data: targetEmp } = await supabaseAdmin
      .from('employees')
      .select('id, date_of_commencement, annual_leave_carry_forward, annual_leave_entitlement_override, employment_type, is_active, full_name, holiday_group, is_owner')
      .eq('id', requestedEmployeeId)
      .maybeSingle()
    if (!targetEmp) {
      return res({ error: 'Employee not found' }, { status: 404 })
    }
    if (targetEmp.is_owner) {
      return res({ error: 'This account is protected.' }, { status: 403 })
    }
    if (targetEmp.is_active === false) {
      return res({ error: 'This employee is deactivated.' }, { status: 400 })
    }
    if (targetEmp.employment_type !== 'full_time') {
      return res({
        error: 'This employee is part-time and does not have leave entitlements. Record their hours from the Work Hours page instead.',
      }, { status: 400 })
    }
    target = targetEmp
  } else {
    if (actor.employment_type !== 'full_time') {
      return res({ error: 'Part-time employees do not have system leave access.' }, { status: 403 })
    }
    target = actor
  }

  // ─── Validate input ────────────────────────────────────────────────────
  const leaveType = String(body.leave_type ?? '')
  const startDate = String(body.start_date ?? '')
  const endDate = String(body.end_date ?? '')
  const isHalfDay = body.is_half_day === true
  const halfDayPeriod = body.half_day_period === 'pm' ? 'pm' : body.half_day_period === 'am' ? 'am' : null
  const reason = body.reason == null ? '' : String(body.reason).trim()
  // MC 附件:病假才允许带,而且路径开头必须是这位员工的 id
  // (上传时 storage 的 RLS 已经挡过一次了,这里是双重确认,
  // 避免有人把别人文件夹底下的路径字符串硬塞进来)。
  const mcAttachmentPathRaw = body.mcAttachmentPath == null ? '' : String(body.mcAttachmentPath).trim()

  if (!LEAVE_TYPES.includes(leaveType)) {
    return res({ error: 'Invalid leave type' }, { status: 400 })
  }
  const dateRe = /^\d{4}-\d{2}-\d{2}$/
  if (!dateRe.test(startDate) || (!isHalfDay && !dateRe.test(endDate))) {
    return res({ error: 'Please choose valid dates.' }, { status: 400 })
  }
  const actualEndDate = isHalfDay ? startDate : endDate
  if (isHalfDay && !halfDayPeriod) {
    return res({ error: 'Please choose AM or PM for a half day.' }, { status: 400 })
  }
  if (actualEndDate < startDate) {
    return res({ error: 'End date cannot be before start date.' }, { status: 400 })
  }
  let mcAttachmentPath: string | null = null
  if (mcAttachmentPathRaw) {
    if (leaveType !== 'medical') {
      return res({ error: 'An MC attachment can only be added to medical leave.' }, { status: 400 })
    }
    if (!mcAttachmentPathRaw.startsWith(`${target.id}/`)) {
      return res({ error: 'That attachment does not belong to this employee.' }, { status: 400 })
    }
    mcAttachmentPath = mcAttachmentPathRaw
  }
  // 自己申请:不能选过去的日期。负责人代员工登记时可以(例如事后补交 MC)。
  if (!isRecordMode) {
    const today = toLocalDateStr(malaysiaToday())
    if (startDate < today) {
      return res({ error: 'You cannot apply for a date in the past.' }, { status: 400 })
    }
  }

  // ─── Load holidays + work week (server-side, service role) ─────────────
  const { data: holidays, error: holidayError } = await supabaseAdmin
    .from('public_holidays')
    .select('holiday_date, applies_to')
    .eq('is_enabled', true)
  if (holidayError) {
    return res({ error: 'Could not load public holidays. Please try again.' }, { status: 500 })
  }
  // 只取适用于这位员工所属组别(华人 / 马来)的公假
  const holidayDates = holidayDatesForGroup(holidays || [], target.holiday_group)

  const { data: wwRow } = await supabaseAdmin
    .from('app_settings')
    .select('value')
    .eq('key', 'work_week')
    .maybeSingle()
  const workWeek = normalizeWorkWeek(wwRow?.value)

  // ─── Overlap + entitlement checks (the part that used to be client-side only) ──
  const spanYears = yearsSpanned(startDate, actualEndDate)
  const { data: existing, error: existingError } = await supabaseAdmin
    .from('leave_applications')
    .select('leave_type, start_date, end_date, is_half_day, total_days')
    .eq('employee_id', target.id)
    .in('status', ['pending', 'approved'])
    .lte('start_date', `${spanYears[spanYears.length - 1]}-12-31`)
    .gte('end_date', `${spanYears[0]}-01-01`)
  if (existingError) {
    return res({ error: 'Could not check existing applications. Please try again.' }, { status: 500 })
  }
  const existingRows = (existing || []) as LeaveSpan[]

  const overlaps = existingRows.some((a) => startDate <= a.end_date && a.start_date <= actualEndDate)
  if (overlaps) {
    return res({
      error: isRecordMode
        ? `${target.full_name} already has a leave application that overlaps these dates.`
        : 'This overlaps with an existing leave application.',
    }, { status: 400 })
  }

  const totalDays =
    countsWorkingDays(leaveType)
      ? calculateWorkingDays(startDate, actualEndDate, isHalfDay, holidayDates, workWeek)
      : calculateLeaveDays(startDate, actualEndDate, isHalfDay)

  if (totalDays <= 0) {
    return res({
      error: 'The selected dates contain no working days (weekends / public holidays are not counted for annual leave).',
    }, { status: 400 })
  }

  // 给经理看的余额(放进批准通知里,帮他决定批不批)
  const n1 = (x: number) => String(Number(x.toFixed(1)))
  let balanceNote = ''
  if (leaveType !== 'unpaid') {
    const newSpan: LeaveSpan = { leave_type: leaveType, start_date: startDate, end_date: actualEndDate, is_half_day: isHalfDay, total_days: totalDays }
    for (const year of spanYears) {
      const baseEntitled = getEntitlementForYear(target, leaveType, year)
      if (baseEntitled === null) continue
      const isCurrentYear = year === malaysiaToday().getFullYear()
      const entitled = leaveType === 'annual' && isCurrentYear
        ? baseEntitled + (Number(target.annual_leave_carry_forward) || 0)
        : baseEntitled
      const used = existingRows
        .filter((a) => a.leave_type === leaveType)
        .reduce((sum, a) => sum + daysInYear(a, year, holidayDates, workWeek), 0)
      const requested = daysInYear(newSpan, year, holidayDates, workWeek)
      if (!balanceNote && requested > 0) {
        balanceNote = `Baki ${n1(Math.max(entitled - used, 0))} hari → ${n1(Math.max(entitled - used - requested, 0))} hari jika diluluskan`
      }
      if (requested > 0 && used + requested > entitled) {
        const label = LEAVE_TYPE_LABELS[leaveType]
        const remaining = Math.max(entitled - used, 0).toFixed(1)
        return res({
          error: isRecordMode
            ? `Not enough ${label} balance for ${year}: ${target.full_name} has ${remaining} day(s) left but this uses ${requested.toFixed(1)}. If the extra days are beyond the entitlement, record them as Unpaid leave instead.`
            : `Insufficient ${label} balance for ${year}. You have ${remaining} day(s) left, but this request uses ${requested.toFixed(1)} day(s) in ${year}.`,
        }, { status: 400 })
      }
    }
  }

  if (leaveType === 'unpaid') {
    const y = spanYears[0]
    const usedUnpaid = existingRows
      .filter((a) => a.leave_type === 'unpaid')
      .reduce((sum, a) => sum + daysInYear(a, y, holidayDates, workWeek), 0)
    balanceNote = `Tanpa gaji tahun ini: ${n1(usedUnpaid)} hari (sebelum permohonan ini)`
  }

  // 员工之前已经在 WhatsApp 发了 MC(当时还没有病假记录):登记病假时自动附上最近那张
  let pendingMcId: string | null = null
  if (leaveType === 'medical' && !mcAttachmentPath) {
    const { data: pm } = await supabaseAdmin
      .from('pending_mc_uploads')
      .select('id, path')
      .eq('employee_id', target.id)
      .is('used_at', null)
      .gte('created_at', new Date(Date.now() - 30 * 86400000).toISOString())
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (pm && String(pm.path).startsWith(`${target.id}/`)) {
      mcAttachmentPath = String(pm.path)
      pendingMcId = String(pm.id)
    }
  }

  // ─── Insert ──────────────────────────────────────────────────────────────
  type InsertRow = {
    employee_id: string
    leave_type: string
    start_date: string
    end_date: string
    is_half_day: boolean
    half_day_period: string | null
    total_days: number
    reason: string
    status: string
    approved_by?: string
    approved_at?: string
    remarks?: string
    mc_attachment_path?: string | null
    last_decision_at?: string | null
  }

  const insertRow: InsertRow = {
    employee_id: target.id,
    leave_type: leaveType,
    start_date: startDate,
    end_date: actualEndDate,
    is_half_day: isHalfDay,
    half_day_period: isHalfDay ? halfDayPeriod : null,
    total_days: totalDays,
    reason,
    status: isRecordMode ? 'approved' : 'pending',
    mc_attachment_path: mcAttachmentPath,
    last_decision_at: isRecordMode ? new Date().toISOString() : null,
  }
  if (isRecordMode) {
    insertRow.approved_by = actor.id
    insertRow.approved_at = new Date().toISOString()
    insertRow.remarks = 'Recorded by manager'
  }

  const { data: inserted, error: insertError } = await supabaseAdmin
    .from('leave_applications')
    .insert(insertRow)
    .select()
    .single()

  if (insertError) {
    return res({ error: `Could not save: ${insertError.message}` }, { status: 400 })
  }
  if (pendingMcId) {
    await supabaseAdmin.from('pending_mc_uploads').update({ used_at: new Date().toISOString() }).eq('id', pendingMcId)
  }

  if (isRecordMode) {
    await logAudit({
      actorId: actor.id,
      action: 'leave.recorded_by_manager',
      targetEmployeeId: target.id,
      leaveApplicationId: inserted.id,
      details: {
        leave_type: leaveType,
        start_date: startDate,
        end_date: actualEndDate,
        total_days: totalDays,
        mc_attached: !!mcAttachmentPath,
      },
    })
  } else {
    await logAudit({
      actorId: actor.id,
      action: 'leave.applied',
      targetEmployeeId: target.id,
      leaveApplicationId: inserted.id,
    })
  }

  // ─── WhatsApp 通知(马来文;失败不影响申请本身)───────────────────────────
  const when = `${fmtRange(startDate, actualEndDate, isHalfDay ? halfDayPeriod : null)} (${fmtDays(totalDays)})`
  if (isRecordMode) {
    await notifyEmployee(target.id, `📝 <b>Cuti direkodkan untuk anda</b>\nPengurus anda merekodkan ${esc(jenis(leaveType))}:\n${when}\nStatus: diluluskan`)
  } else {
    await notifyManagers('', actor.id, undefined, {
      template: WA_TEMPLATES.newRequestV3,
      params: [target.full_name, jenis(leaveType), when, reason ? reason.slice(0, 200) : '-', balanceNote || '-'],
      fallback: {
        template: WA_TEMPLATES.newRequest,
        params: [target.full_name, `${jenis(leaveType)}, ${when}`, reason ? reason.slice(0, 200) : '-', balanceNote || 'Tekan butang di bawah'],
      },
      buttonPayloads: [`a:${inserted.id}`, `r:${inserted.id}`],
    })
  }

  return res({ application: inserted })
}

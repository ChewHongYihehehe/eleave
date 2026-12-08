import { NextRequest, NextResponse } from 'next/server'
import { loadApplyLink, markApplyLinkUsed } from '@/lib/waApplyLink'
import { submitLeave, LEAVE_TYPES } from '@/lib/leaveSubmit'
import { buildYearReport } from '@/lib/reportData'
import { fmtNum, loadReportInputs } from '@/lib/waReports'
import { malaysiaToday, toLocalDateStr } from '@/lib/dateUtils'
import { fmtDays, fmtRange } from '@/lib/telegram'
import { LEAVE_TYPE_LABELS } from '@/lib/leaveRules'
import { waSendText } from '@/lib/whatsapp'

// WhatsApp 请假表格(/wa/apply/[token])背后的 API。
// 不用登录:token 就是身份(见 lib/waApplyLink.ts)。真正的检查都在 submitLeave,和网站一样。

export const dynamic = 'force-dynamic'

const COMPANY_WA = (process.env.WHATSAPP_DISPLAY_NUMBER || '601160691693').replace(/\D/g, '')

const REASON_TEXT: Record<string, string> = {
  not_found: 'This link is not valid. Please send any message to the company WhatsApp to get a new one.',
  expired: 'This link has expired (30 minutes). Please send any message to the company WhatsApp to get a new one.',
  used: 'This link has already been used. To apply again, send any message to the company WhatsApp.',
  inactive: 'Your account cannot apply for leave here. Please contact HR.',
}

export async function GET(_req: NextRequest, { params }: { params: { token: string } }) {
  const state = await loadApplyLink(params.token)
  if (!state.ok) return NextResponse.json({ error: REASON_TEXT[state.reason], companyWa: COMPANY_WA }, { status: 410 })
  const emp = state.employee
  const year = malaysiaToday().getFullYear()
  const yr = buildYearReport(await loadReportInputs(year, { includeManagers: true })).fullTime.find((r) => r.emp.id === emp.id)
  return NextResponse.json({
    name: emp.full_name,
    today: toLocalDateStr(malaysiaToday()),
    annualLeft: yr ? fmtNum(yr.alBalance) : null,
    mcLeft: yr ? fmtNum(Math.max(yr.mcEntitled - yr.mcTaken, 0)) : null,
    companyWa: COMPANY_WA,
  })
}

export async function POST(req: NextRequest, { params }: { params: { token: string } }) {
  const state = await loadApplyLink(params.token)
  if (!state.ok) return NextResponse.json({ error: REASON_TEXT[state.reason] }, { status: 410 })
  const emp = state.employee

  let b: Record<string, unknown>
  try {
    b = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid request' }, { status: 400 })
  }
  const leaveType = String(b.leave_type ?? '')
  const start = String(b.start_date ?? '')
  const endRaw = String(b.end_date ?? '')
  const duration = String(b.duration ?? 'full')
  const isHalfDay = duration === 'am' || duration === 'pm'
  const reason = String(b.reason ?? '').trim().slice(0, 200)
  if (!LEAVE_TYPES.includes(leaveType)) return NextResponse.json({ error: 'Please choose a leave type.' }, { status: 400 })
  if (isHalfDay && endRaw && endRaw !== start) {
    return NextResponse.json({ error: 'A half day can only be one day. Set the last day the same as the first day.' }, { status: 400 })
  }

  const result = await submitLeave(emp, {
    leave_type: leaveType,
    start_date: start,
    end_date: isHalfDay || !endRaw ? start : endRaw,
    is_half_day: isHalfDay,
    half_day_period: isHalfDay ? duration : null,
    reason,
  })
  if (result.status !== 200) return NextResponse.json({ error: result.body?.error ?? 'Could not submit.' }, { status: result.status })

  await markApplyLinkUsed(params.token)
  const app = result.body.application as { leave_type: string; start_date: string; end_date: string; total_days: number; is_half_day: boolean; half_day_period: string | null }
  const summary = `${(LEAVE_TYPE_LABELS[app.leave_type] ?? app.leave_type).replace(/\s*\(.*\)$/, '')}, ${fmtRange(app.start_date, app.end_date, app.is_half_day ? app.half_day_period : null)} (${fmtDays(app.total_days)})`
  if (emp.whatsapp_phone) {
    await waSendText(
      emp.whatsapp_phone,
      `✅ Submitted / Dihantar\n${summary}${reason ? `\nReason: ${reason}` : ''}\n\nWaiting for your manager. You will get a WhatsApp when it is decided.\nMenunggu kelulusan. Anda akan dimaklumkan melalui WhatsApp.`
    )
  }
  return NextResponse.json({ ok: true, summary, companyWa: COMPANY_WA })
}

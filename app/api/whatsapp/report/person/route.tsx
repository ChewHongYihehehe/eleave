import { NextRequest, NextResponse } from 'next/server'
import { loadReportInputs, personCard, verifyReportUrl } from '@/lib/waReports'
import { renderPersonImage } from '@/lib/waPersonImage'
import { malaysiaToday } from '@/lib/dateUtils'

// 单个员工的请假详情(PNG)。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('person', new URL(request.url).searchParams)
  if (!params?.id) return NextResponse.json({ error: 'Link expired' }, { status: 403 })

  const year = Number(params.year) || malaysiaToday().getFullYear()
  const card = personCard(await loadReportInputs(year, { includeManagers: true }), params.id)
  if (!card) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const today = malaysiaToday()
  return renderPersonImage(card, `${today.getDate()} ${MONTHS[today.getMonth()]} ${today.getFullYear()}`)
}

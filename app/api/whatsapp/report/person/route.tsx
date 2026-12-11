import { NextRequest, NextResponse } from 'next/server'
import { loadReportInputs, personCard, verifyReportUrl } from '@/lib/waReports'
import { renderPersonImage, renderBalanceCard } from '@/lib/waPersonImage'
import { malaysiaToday } from '@/lib/dateUtils'

// 单个员工的请假详情(PNG)。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const MONTHS = ['Jan', 'Feb', 'Mac', 'Apr', 'Mei', 'Jun', 'Jul', 'Ogo', 'Sep', 'Okt', 'Nov', 'Dis']

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('person', new URL(request.url).searchParams)
  if (!params?.id) return NextResponse.json({ error: 'Link expired' }, { status: 403 })

  const year = Number(params.year) || malaysiaToday().getFullYear()
  const card = personCard(await loadReportInputs(year, { includeManagers: true }), params.id)
  if (!card) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const today = malaysiaToday()
  const asOf = `${today.getDate()} ${MONTHS[today.getMonth()]} ${today.getFullYear()}`
  // view=bal:员工自己看的余额卡(不列记录);否则是负责人看的详情(余额 + 记录)
  if (params.view === 'bal' && card.al) return renderBalanceCard(card, asOf)
  return renderPersonImage(card, asOf)
}

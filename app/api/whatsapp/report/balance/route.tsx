import { NextRequest, NextResponse } from 'next/server'
import { balanceRows, loadReportInputs, verifyReportUrl } from '@/lib/waReports'
import { renderBalanceImage } from '@/lib/waBalanceImage'
import { malaysiaToday } from '@/lib/dateUtils'

// 全员年假余额表(PNG)。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('balance', new URL(request.url).searchParams)
  if (!params) return NextResponse.json({ error: 'Link expired' }, { status: 403 })

  const year = Number(params.year) || malaysiaToday().getFullYear()
  const rows = balanceRows(await loadReportInputs(year))
  const today = malaysiaToday()
  const asOf = `${today.getDate()} ${MONTHS[today.getMonth()]} ${today.getFullYear()}`

  return renderBalanceImage(rows, year, asOf)
}

import { NextRequest, NextResponse } from 'next/server'
import { verifyReportUrl } from '@/lib/waReports'
import { loadWeek } from '@/lib/waImageData'
import { renderWeekImage } from '@/lib/waMoreImages'
import { malaysiaToday, toLocalDateStr } from '@/lib/dateUtils'

// 本周谁请假(周历 PNG)。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('week', new URL(request.url).searchParams)
  if (!params?.start || !/^\d{4}-\d{2}-\d{2}$/.test(params.start)) return NextResponse.json({ error: 'Link expired' }, { status: 403 })
  return renderWeekImage(await loadWeek(params.start, toLocalDateStr(malaysiaToday())))
}

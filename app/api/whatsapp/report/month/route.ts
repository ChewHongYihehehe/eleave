import { NextRequest, NextResponse } from 'next/server'
import { buildMonthWorkbook, loadReportInputs, verifyReportUrl } from '@/lib/waReports'

// 每月报表 Excel。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('month', new URL(request.url).searchParams)
  if (!params) return NextResponse.json({ error: 'Link expired' }, { status: 403 })

  const year = Number(params.year)
  const month = Number(params.month)
  if (!year || !month || month < 1 || month > 12) return NextResponse.json({ error: 'Bad month' }, { status: 400 })

  const buf = await buildMonthWorkbook(await loadReportInputs(year), month)
  const name = `Leave-Report-${year}-${String(month).padStart(2, '0')}.xlsx`
  return new NextResponse(new Uint8Array(buf), {
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${name}"`,
      'Cache-Control': 'no-store',
    },
  })
}

import { NextRequest, NextResponse } from 'next/server'
import { verifyReportUrl } from '@/lib/waReports'
import { loadMyRecords } from '@/lib/waImageData'
import { renderRecordsImage } from '@/lib/waMoreImages'
import { malaysiaToday } from '@/lib/dateUtils'

// 员工自己的请假记录(PNG)。只给 WhatsApp 用:链接要有签名,1 小时后失效。

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

export async function GET(request: NextRequest) {
  const params = verifyReportUrl('records', new URL(request.url).searchParams)
  if (!params?.id) return NextResponse.json({ error: 'Link expired' }, { status: 403 })
  const data = await loadMyRecords(params.id)
  if (!data) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  const t = malaysiaToday()
  return renderRecordsImage(data, `${t.getDate()} ${MONTHS[t.getMonth()]} ${t.getFullYear()}`)
}

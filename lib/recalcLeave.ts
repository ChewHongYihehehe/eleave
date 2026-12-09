import { supabase } from './supabaseClient'
import type { WorkWeek } from './leaveRules'
import { recalcAnnualLeaveWith, type RecalcScope } from './recalcCore'

/** 网站(浏览器)用:用登录者的 client 重算。逻辑在 recalcCore.ts。 */
export function recalcAnnualLeave(scope: RecalcScope, workWeekOverride?: WorkWeek) {
  return recalcAnnualLeaveWith(scope, supabase, workWeekOverride)
}

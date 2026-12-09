import type { SupabaseClient } from '@supabase/supabase-js'

// 年终结算(leave_year_close):每人每年一行,记下当年的结转(carry_in)和带去下一年的天数(carry_out)。
// employees.annual_leave_carry_forward 只代表「今年」的结转;看往年报表时,用这里的记录才对。

/** 把某一年的结转记录贴到员工资料上(bf_for_year)。表还没建或读取失败就原样回传。 */
export async function attachYearCarry<T extends { id: string }>(client: SupabaseClient, year: number, employees: T[]): Promise<(T & { bf_for_year?: number | null })[]> {
  const { data, error } = await client.from('leave_year_close').select('employee_id, carry_in').eq('year', year)
  if (error || !data || data.length === 0) return employees
  const m = new Map(data.map((r) => [r.employee_id as string, Number(r.carry_in)]))
  return employees.map((e) => (m.has(e.id) ? { ...e, bf_for_year: m.get(e.id) } : e))
}

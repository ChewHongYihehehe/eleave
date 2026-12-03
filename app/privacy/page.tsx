import type { Metadata } from 'next'
import type { ReactNode } from 'react'

// 隐私政策(公开页面,不用登录)。Meta 要求 App 发布前填一个隐私政策网址:
// https://<网站>/privacy
// 内容要和实际做法一致;以后多收集了什么资料,记得回来改。

export const metadata: Metadata = { title: 'Privacy Policy · E-Leave' }

const UPDATED = '2 December 2026'

export default function PrivacyPage() {
  return (
    <main className="mx-auto max-w-2xl px-5 py-10 text-[15px] leading-relaxed text-gray-800">
      <h1 className="text-2xl font-semibold text-gray-900">Privacy Policy</h1>
      <p className="mt-1 text-sm text-gray-500">E-Leave · Pure Water House · Last updated {UPDATED}</p>

      <Section title="Who we are">
        E-Leave is the internal leave application and approval system of Pure Water House (Kuala Terengganu, Malaysia),
        website <a className="text-blue-600 underline" href="https://www.purewaternature.com/">purewaternature.com</a>.
        It is used only by our own employees and managers.
      </Section>

      <Section title="What we collect">
        <ul className="list-disc space-y-1 pl-5">
          <li>Employee details: name, staff ID, start date, employment type, IC number (optional).</li>
          <li>Leave records: leave type, dates, reason, approval status, and medical certificates you upload.</li>
          <li>Contact details for notifications: WhatsApp phone number and, if you connect it, Telegram chat ID.</li>
          <li>Messages you send to our WhatsApp number, and button taps on our notifications.</li>
        </ul>
      </Section>

      <Section title="How we use it">
        We use this information only to process leave applications, calculate leave balances, prepare HR and payroll
        reports, and send you notifications about your leave (for example, new requests to managers and approval results to
        employees). We do not use it for marketing and we do not sell it.
      </Section>

      <Section title="WhatsApp notifications">
        We send notifications through the WhatsApp Business Platform (Meta). Messages and your phone number are processed by
        Meta to deliver them. You will only receive WhatsApp messages if HR has registered your WhatsApp number in E-Leave
        with your consent. To stop receiving them, ask HR to remove your number.
      </Section>

      <Section title="Who can see it">
        Employees can see their own records. Managers and HR can see the records of the staff they manage. Our service
        providers (Supabase for data storage, Vercel for hosting, Meta for WhatsApp, Telegram if you connect it) process data
        only to run this system.
      </Section>

      <Section title="How long we keep it">
        We keep leave and employment records for as long as needed for employment and legal purposes, and delete them when
        they are no longer required.
      </Section>

      <Section title="Your rights">
        You may ask to see or correct your personal data, or ask us to delete data we no longer need, by contacting HR or
        emailing <a className="text-blue-600 underline" href="mailto:purewaterld@yahoo.com">purewaterld@yahoo.com</a>.
      </Section>
    </main>
  )
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-7">
      <h2 className="text-lg font-semibold text-gray-900">{title}</h2>
      <div className="mt-2">{children}</div>
    </section>
  )
}

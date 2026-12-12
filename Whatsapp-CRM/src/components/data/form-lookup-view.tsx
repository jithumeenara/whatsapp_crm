"use client"

/**
 * "Find your confirmation": a person types the reference they were given
 * and the last 4 digits of the phone number they entered, and sees their
 * confirmation again (and can download the PDF if the business allows).
 *
 * Every failure reads the same — the server gives nothing away, and neither
 * does this page. The answers that come back are already masked.
 */

import { useCallback, useMemo, useRef, useState } from "react"
import { Loader2, Search } from "lucide-react"
import { apiFetch, ApiError } from "@/lib/api-fetch"
import { langInfo, type FormLang } from "@/lib/data-store/form-i18n"
import type { PublicFormField } from "@/lib/data-store/public-form"
import type { Answers } from "@/lib/data-store/confirmation-view"
import { FormConfirmation } from "./form-confirmation"
import { formStrings } from "./form-strings"

interface Found {
  lang: FormLang
  fields: PublicFormField[]
  shared: Answers
  people: Answers[]
  groupLabel: string | null
  groupKeys: string[]
  nameKey: string | null
  summaryKeys: string[]
  personKeys: string[]
  title: string | null
  reference: string
  submittedAt: string | null
  timeZone: string
  showTime: boolean
  allowPrint: boolean
  message: string
  copy: Record<string, string>
  pdf: string | null
}

export function FormLookupView(props: {
  token: string
  languages: FormLang[]
  startLang: FormLang
  copy: Record<string, Record<string, string>>
  businessName: string | null
  color: string
  logoUrl: string | null
}) {
  const [chosen, setChosen] = useState<FormLang | null>(null)
  const lang = chosen ?? props.startLang
  const t = useMemo(() => formStrings(lang, props.copy[lang] ?? {}), [lang, props.copy])
  const rtl = langInfo(lang).rtl
  const [ref, setRef] = useState("")
  const [last4, setLast4] = useState("")
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [found, setFound] = useState<Found | null>(null)
  const [copied, setCopied] = useState(false)
  // Only the newest answer may write (a slow first answer must not replace a later one).
  const seq = useRef(0)

  const submit = useCallback(async () => {
    if (sending) return
    const mine = ++seq.current
    setSending(true)
    setError(null)
    try {
      const res = await apiFetch(`/api/forms/${encodeURIComponent(props.token)}/lookup`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ref, last4, lang }),
      })
      const data = (await res.json()) as Found & { ok?: boolean }
      if (mine !== seq.current) return
      if (!data.ok) throw new ApiError("", 404)
      setFound(data)
    } catch (err) {
      if (mine !== seq.current) return
      console.error("[form-lookup] failed:", err instanceof Error ? err.message : err)
      const status = err instanceof ApiError ? err.status : 0
      setError(status === 429 ? t.lookupTooMany : status === 404 || status === 0 ? t.lookupNotFound : t.errGeneric)
    } finally {
      if (mine === seq.current) setSending(false)
    }
  }, [sending, props.token, ref, last4, lang, t])

  const foundT = useMemo(() => (found ? formStrings(found.lang, found.copy) : null), [found])
  const business = props.businessName || ""
  const style = { "--primary": props.color, "--primary-foreground": "#ffffff" } as React.CSSProperties

  async function copyRef(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1800)
    } catch {
      setError(t.errGeneric)
    }
  }

  return (
    <div lang={lang} dir={rtl ? "rtl" : "ltr"} style={style} className="min-h-dvh bg-slate-50">
      <header className="bg-primary text-white print:bg-white print:text-slate-900">
        <div className="mx-auto flex w-full max-w-2xl items-center gap-3.5 px-4 py-5">
          {props.logoUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={props.logoUrl} alt="" width={48} height={48} className="h-12 w-12 shrink-0 rounded-2xl bg-white object-contain p-1.5" />
          ) : business ? (
            <span className="grid h-12 w-12 shrink-0 place-items-center rounded-2xl bg-white/95 text-[20px] font-bold text-primary">{business.trim().charAt(0).toUpperCase()}</span>
          ) : null}
          <p className="min-w-0 flex-1 text-balance text-[18px] font-bold leading-snug">{business}</p>
          {props.languages.length > 1 && !found && (
            <div role="group" aria-label={t.language} className="flex flex-wrap justify-end gap-0.5 rounded-full bg-white/15 p-0.5 text-[12px] font-medium ring-1 ring-white/25">
              {props.languages.map((l) => (
                <button key={l} type="button" lang={l} onClick={() => setChosen(l)} aria-pressed={lang === l} className={`rounded-full px-3 py-1 ${lang === l ? "bg-white text-slate-900" : "text-white/90 hover:text-white"}`}>
                  {langInfo(l).native}
                </button>
              ))}
            </div>
          )}
        </div>
      </header>

      <main className="mx-auto w-full max-w-3xl px-4 py-6">
        <div className="rounded-3xl bg-white px-5 py-6 shadow-sm ring-1 ring-slate-200 sm:px-8">
          {found && foundT ? (
            <FormConfirmation
              t={foundT}
              lang={found.lang}
              timeZone={found.timeZone}
              title={found.title}
              summaryKeys={found.summaryKeys}
              personKeys={found.personKeys}
              showTime={found.showTime}
              allowPrint={found.allowPrint}
              fields={found.fields}
              optionText={(key, value) => found.copy[`opt:${key}:${value.trim()}`] ?? value}
              shared={found.shared}
              people={found.people}
              groupLabel={found.groupLabel}
              groupKeys={found.groupKeys}
              nameKey={found.nameKey}
              message={found.message}
              reference={found.reference}
              submittedAt={found.submittedAt}
              copied={copied}
              onCopy={copyRef}
              pdfHref={found.pdf ? `${found.pdf}&lang=${encodeURIComponent(found.lang)}` : null}
              anotherLabel={foundT.lookupAnother}
              onAnother={() => {
                setFound(null)
                setRef("")
                setLast4("")
                setError(null)
              }}
            />
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault()
                void submit()
              }}
              className="flex flex-col gap-4"
              noValidate
            >
              <div>
                <h1 className="text-balance text-[22px] font-bold leading-snug text-slate-900">{t.lookupTitle}</h1>
                <p className="mt-1 text-[14.5px] leading-relaxed text-slate-600">{t.lookupIntro}</p>
              </div>
              <label className="flex flex-col gap-1.5 text-[14px] font-medium text-slate-800">
                {t.lookupRef}
                <input
                  value={ref}
                  onChange={(e) => setRef(e.target.value)}
                  name="reference"
                  inputMode="text"
                  autoComplete="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  maxLength={40}
                  dir="ltr"
                  placeholder="7K2M-9QXD-R5TB"
                  className="h-12 rounded-xl border border-slate-300 bg-white px-3.5 font-mono text-[16px] tracking-wide text-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-primary"
                />
              </label>
              <label className="flex flex-col gap-1.5 text-[14px] font-medium text-slate-800">
                {t.lookupLast4}
                <input
                  value={last4}
                  onChange={(e) => setLast4(e.target.value.replace(/\D/g, "").slice(0, 4))}
                  name="last4"
                  inputMode="numeric"
                  pattern="[0-9]*"
                  autoComplete="off"
                  maxLength={4}
                  dir="ltr"
                  placeholder="1234"
                  className="h-12 w-32 rounded-xl border border-slate-300 bg-white px-3.5 text-center font-mono text-[18px] tracking-[0.3em] text-slate-900 outline-none focus-visible:ring-2 focus-visible:ring-primary"
                />
              </label>
              {error && (
                <p role="alert" className="rounded-xl bg-red-50 px-3.5 py-2.5 text-[14px] text-red-800 ring-1 ring-red-100">{error}</p>
              )}
              <button
                type="submit"
                disabled={sending || !ref.trim() || last4.length !== 4}
                className="inline-flex min-h-12 items-center justify-center gap-2 rounded-xl bg-primary px-5 text-[15px] font-semibold text-white transition-opacity hover:opacity-90 disabled:opacity-50"
              >
                {sending ? <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden="true" /> : <Search className="h-4 w-4" aria-hidden="true" />}
                {sending ? t.lookupSearching : t.lookupFind}
              </button>
            </form>
          )}
        </div>
      </main>
    </div>
  )
}

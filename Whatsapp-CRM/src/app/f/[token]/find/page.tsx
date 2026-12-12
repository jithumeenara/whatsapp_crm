import type { Metadata } from 'next'
import { notFound } from 'next/navigation'
import { headers as nextHeaders } from 'next/headers'
import { formLangList, liveCopy, pickLang } from '@/lib/data-store/form-i18n'
import { loadPublicForm, publicFormSources } from '@/lib/data-store/public-form-server'
import { ensureDataStoreColumns } from '@/lib/data-store/schema'
import { FormLookupView } from '@/components/data/form-lookup-view'

export const dynamic = 'force-dynamic'

export async function generateMetadata({ params }: { params: Promise<{ token: string }> }): Promise<Metadata> {
  const { token } = await params
  await ensureDataStoreColumns().catch(() => {})
  const form = await loadPublicForm(token).catch(() => null)
  const name = form?.businessName ?? 'Confirmation'
  return { title: { absolute: name } }
}

/**
 * Where a person finds their confirmation again. A form without the lookup
 * switched on is a plain 404, the same as a wrong link.
 */
export default async function FindConfirmationPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>
}) {
  const { token } = await params
  const query = await searchParams
  await ensureDataStoreColumns().catch(() => {})
  const form = await loadPublicForm(token)
  const cp = form?.config.confirm_page
  if (!form || !form.config.enabled || !cp?.enabled || !cp.lookup) notFound()

  const sources = publicFormSources(form)
  const languages = formLangList(form.config.languages)
  const copy = Object.fromEntries(languages.map((l) => [l, liveCopy(form.config.copy, l, sources, form.config.languages.main)]))
  const headers = await nextHeaders()
  const startLang = pickLang(form.config.languages, [
    typeof query.lang === 'string' ? query.lang : null,
    ...(headers.get('accept-language') ?? '').split(',').map((p) => p.split(';')[0].trim()),
  ])

  return (
    <FormLookupView
      token={token}
      languages={languages}
      startLang={startLang}
      copy={copy}
      businessName={form.brand.name ?? form.businessName}
      color={form.brand.color}
      logoUrl={form.brand.logoUrl}
    />
  )
}

import { HOW_TO_CHECK } from '@/lib/meta/giveaway-draw'
import type { PublicProof } from '@/lib/meta/giveaway'

function when(d: Date | null, timeZone: string): string {
  if (!d) return '—'
  return d.toLocaleString('en-IN', { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', timeZone })
}

function Hash({ label, value, note }: { label: string; value: string | null; note?: string }) {
  return (
    <div className="space-y-1">
      <dt className="text-sm font-medium text-slate-700">{label}</dt>
      <dd className="break-all rounded-md bg-slate-100 px-3 py-2 font-mono text-xs text-slate-800">{value ?? 'Not yet'}</dd>
      {note && <dd className="text-xs text-slate-500">{note}</dd>}
    </div>
  )
}

export function ProofView({ proof, token }: { proof: PublicProof; token: string }) {
  const tz = proof.timezone
  const drawn = proof.status === 'drawn'
  return (
    <main className="mx-auto w-full max-w-2xl space-y-6 px-4 py-8">
      <header className="space-y-2">
        <p className="text-sm text-slate-500">Giveaway proof · {proof.channel === 'instagram' ? 'Instagram' : 'Facebook'}</p>
        <h1 className="text-2xl font-semibold text-balance break-words">{proof.title}</h1>
        {proof.post_permalink && (
          <a href={proof.post_permalink} target="_blank" rel="noopener noreferrer" className="inline-block text-sm font-medium text-blue-700 underline underline-offset-2">
            Open the post
          </a>
        )}
        <p className="text-sm text-slate-600">
          Window: {when(proof.starts_at, tz)} – {when(proof.ends_at, tz)} ({tz})
        </p>
      </header>

      {!drawn && (
        <p role="status" className="rounded-lg border border-amber-300 bg-amber-50 px-4 py-3 text-sm text-amber-900">
          Not drawn yet. The entries are frozen and the seed hash below was published before the draw.
        </p>
      )}

      {drawn && (
        <section aria-labelledby="winners" className="rounded-lg border border-slate-200 bg-white p-4">
          <h2 id="winners" className="mb-3 text-lg font-semibold">Winners</h2>
          {proof.winners.length === 0 ? (
            <p className="text-sm text-slate-600">No winners were drawn.</p>
          ) : (
            <ol className="space-y-1">
              {proof.winners.map((w) => (
                <li key={w.rank} className="flex gap-3 text-sm">
                  <span className="w-6 shrink-0 tabular-nums text-slate-500">{w.rank}.</span>
                  <span className="min-w-0 break-words font-medium">{w.display}</span>
                </li>
              ))}
            </ol>
          )}
          <p className="mt-3 text-xs text-slate-500">Drawn {when(proof.drawn_at, tz)}</p>
        </section>
      )}

      <section aria-labelledby="rules" className="rounded-lg border border-slate-200 bg-white p-4">
        <h2 id="rules" className="mb-3 text-lg font-semibold">Rules</h2>
        <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">
          {proof.rules.map((r) => <li key={r}>{r}</li>)}
        </ul>
        <p className="mt-3 text-sm text-slate-700">
          <span className="font-medium tabular-nums">{proof.entries_count.toLocaleString('en-IN')}</span> {proof.entries_count === 1 ? 'person qualified' : 'people qualified'};{' '}
          {proof.winners_count} {proof.winners_count === 1 ? 'winner' : 'winners'}.
        </p>
      </section>

      <section aria-labelledby="proof" className="rounded-lg border border-slate-200 bg-white p-4">
        <h2 id="proof" className="mb-3 text-lg font-semibold">Proof</h2>
        <dl className="space-y-4">
          <Hash label="Giveaway id (part of every entry id)" value={proof.giveaway_id} />
          <Hash label="Seed hash (published at close)" value={proof.seed_hash} note={`Closed ${when(proof.closed_at, tz)}`} />
          <Hash label="Entries hash" value={proof.entries_hash} />
          <Hash label="Seed (revealed after the draw)" value={proof.seed} />
        </dl>
      </section>

      <section aria-labelledby="check" className="rounded-lg border border-slate-200 bg-white p-4">
        <h2 id="check" className="mb-3 text-lg font-semibold">How to check</h2>
        <ol className="list-decimal space-y-2 pl-5 text-sm text-slate-700">
          {HOW_TO_CHECK.map((s) => <li key={s}>{s}</li>)}
        </ol>
        <a
          href={`/g/${encodeURIComponent(token)}/entries`}
          download="giveaway-entries.json"
          className="mt-4 inline-flex min-h-11 items-center rounded-md border border-slate-300 bg-white px-4 text-sm font-medium text-slate-900 hover:bg-slate-50 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-blue-600"
        >
          Download entry list (JSON)
        </a>
      </section>
    </main>
  )
}


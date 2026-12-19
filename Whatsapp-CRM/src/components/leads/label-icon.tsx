import { isImageIcon } from "@/lib/leads/label-icon"

/** An emoji, or the uploaded image drawn small; decorative (the label is always next to it). */
export function LabelIcon({ icon, className = "h-3.5 w-3.5" }: { icon: string; className?: string }) {
  if (!icon) return null
  if (isImageIcon(icon)) {
    // eslint-disable-next-line @next/next/no-img-element -- a tiny data: URL icon, nothing to optimise
    return <img src={icon} alt="" aria-hidden="true" width={14} height={14} className={`${className} shrink-0 rounded-sm object-contain`} />
  }
  return <span aria-hidden="true">{icon}</span>
}

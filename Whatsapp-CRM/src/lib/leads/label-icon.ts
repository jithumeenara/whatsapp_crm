/**
 * A score level, source, call outcome or close reason has an icon that is
 * either an emoji or an uploaded image (a data:image URL, set in Settings →
 * Leads). Places that can only hold text — a <select> option, a short
 * badge — must not print the image's code as text.
 */
export function isImageIcon(icon: string | null | undefined): boolean {
  // Only an uploaded image: the settings route drops link icons on save
  // and on read, so nothing here ever loads an outside address.
  return (icon ?? "").trim().startsWith("data:image/")
}

/** The icon as text for an option or a badge: the emoji, or nothing for an image. */
export function iconText(icon: string | null | undefined): string {
  return isImageIcon(icon) ? "" : (icon ?? "").trim()
}

/** "🔥 Hot", or just "Hot" when the icon is an image or missing. */
export function optionText(item: { icon?: string | null; label: string }): string {
  const t = iconText(item.icon)
  return t ? `${t} ${item.label}` : item.label
}

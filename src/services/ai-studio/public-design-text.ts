import {
  COLOR_KEYWORDS,
  DECORATION_KEYWORDS,
  SHAPE_KEYWORDS,
  THEME_KEYWORDS,
} from "../ai-image/tag-extractor"

/**
 * The public title and description of a gallery design, built only from its attributes.
 *
 * The customer's own prompt is never used (22 Dec 2026). Prompts routinely carry a name, a message
 * or a birthday ("Happy 30th Riya"), and the gallery is public and indexed. What is used here:
 *
 * - occasion, style, flavour and shape: only values on the Studio's fixed option lists;
 * - tiers and weight: numbers;
 * - tags: only words from the tag extractor's fixed colour, decoration, shape and theme lists. The
 *   zodiac sign is in the tags too and is left out, since it points to a birthday.
 *
 * Character and brand themes (Disney, Marvel and so on) are left out of the public wording.
 *
 * No AI call: the same input always gives the same words.
 */
export type PublicDesignInput = {
  occasion?: string | null
  style?: string | null
  flavor?: string | null
  shape?: string | null
  tiers?: string | number | null
  weight?: string | number | null
  tags?: string[] | null
}

/**
 * The Studio's own option lists (storefront ai-cake-studio-config.json). Anything else in these
 * columns — only possible from a hand-made request — is dropped rather than published.
 */
const OCCASIONS = new Set(["birthday", "anniversary", "wedding", "festival", "kids", "special"])
const STYLES = new Set(["realistic", "cartoon", "luxury", "minimal", "3d sculpted", "wedding", "kids"])
const FLAVORS = new Set([
  "chocolate", "vanilla", "red velvet", "strawberry", "butterscotch", "salted caramel", "mango",
  "blueberry", "lemon",
])
const SHAPES = new Set(["round", "square", "heart", "oval"])

const BRANDED_THEMES = new Set([
  "spiderman", "batman", "avengers", "disney", "frozen", "elsa", "mickey", "minnie", "minecraft",
])

const TIER_WORDS: Record<number, string> = {
  2: "two-tier",
  3: "three-tier",
  4: "four-tier",
  5: "five-tier",
}

const OCCASION_WORDS: Record<string, string> = {
  special: "celebration",
  kids: "kids' party",
}

function known(value: string | null | undefined, list: Set<string>): string | null {
  const v = (value ?? "").trim().toLowerCase()
  return list.has(v) ? v : null
}

function pick(tags: string[], list: string[], max: number, skip?: Set<string>): string[] {
  const allowed = new Set(list)
  return tags.filter((t) => allowed.has(t) && !skip?.has(t)).slice(0, max)
}

function titleCase(text: string): string {
  return text.replace(/(^|[\s-])([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase())
}

function listJoin(items: string[]): string {
  return items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`
}

export function publicDesignText(input: PublicDesignInput): { title: string; description: string } {
  const tags = (input.tags ?? []).map((t) => String(t).toLowerCase().trim())

  const occasionRaw = known(input.occasion, OCCASIONS)
  const occasion = occasionRaw ? OCCASION_WORDS[occasionRaw] ?? occasionRaw : null
  const style = known(input.style, STYLES)
  const flavor = known(input.flavor, FLAVORS)
  const shape = known(input.shape, SHAPES) ?? pick(tags, SHAPE_KEYWORDS, 1)[0] ?? null
  const tierCount = Number(input.tiers)
  const tiers = Number.isInteger(tierCount) ? TIER_WORDS[tierCount] ?? null : null
  const weightNum = Number(input.weight)
  const weight = Number.isFinite(weightNum) && weightNum > 0 && weightNum <= 20 ? weightNum : null

  const colors = pick(tags, COLOR_KEYWORDS, 2, new Set(["dark", "bright", "muted", "cream"]))
  const decorations = pick(tags, DECORATION_KEYWORDS, 2, new Set(colors))
  const theme = pick(tags, THEME_KEYWORDS, 1, BRANDED_THEMES)[0] ?? null

  const titleWords = [colors[0], tiers, shape, theme, occasion, "cake"].filter(Boolean) as string[]
  const title = titleCase(titleWords.join(" "))

  const cakeWords = [tiers, shape, occasion, "cake"].filter(Boolean).join(" ")
  let description = `A ${cakeWords}`
  if (colors.length) description += ` in ${listJoin(colors)}`
  if (decorations.length) description += ` with ${listJoin(decorations)} details`
  if (theme) description += `, ${theme} theme`
  description += style ? `, designed with AI in a ${style.replace(/^3d/, "3D")} style.` : ", designed with AI."
  const extras = [flavor ? `${titleCase(flavor)} flavour` : null, weight ? `${weight} kg` : null].filter(Boolean)
  if (extras.length) description += ` ${extras.join(", ")}.`

  return { title, description }
}

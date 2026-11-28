import { seoDb } from "../seo/db"
import { GeoError } from "./types"

/**
 * The benchmark question bank. Wording is never edited: a change is a new version, and a run keeps
 * pointing at the exact versions it asked. Switching a question off keeps all of its history.
 */

const KEY = /^[A-Z]{1,6}-\d{1,4}$/
const CATEGORIES = ["brand", "product", "ingredient", "ritual", "corporate", "competitor", "other"]

const cleanText = (t: unknown) => String(t ?? "").replace(/\s+/g, " ").trim()

function checkText(text: string): void {
  if (text.length < 8 || text.length > 500) throw new GeoError("A question must be 8–500 characters.")
}

export async function addPrompt(
  siteId: string,
  input: { key?: unknown; category?: unknown; text?: unknown; branded?: unknown },
  by: string
): Promise<{ id: string }> {
  const key = String(input.key ?? "").trim().toUpperCase()
  const category = String(input.category ?? "")
  const text = cleanText(input.text)
  if (!KEY.test(key)) throw new GeoError("The ID must look like PJ-26.")
  if (!CATEGORIES.includes(category)) throw new GeoError("Choose a category.")
  checkText(text)
  const client = await seoDb().connect()
  try {
    await client.query("BEGIN")
    const { rows } = await client.query(
      `INSERT INTO geo.prompts (site_id, key, category, created_by) VALUES ($1, $2, $3, $4)
       ON CONFLICT (site_id, key) DO NOTHING RETURNING id`,
      [siteId, key, category, by]
    )
    if (!rows[0]) throw new GeoError(`${key} already exists.`)
    await client.query(
      `INSERT INTO geo.prompt_versions (prompt_id, site_id, version, text, branded, created_by) VALUES ($1, $2, 1, $3, $4, $5)`,
      [rows[0].id, siteId, text, input.branded === true, by]
    )
    await client.query("COMMIT")
    return { id: rows[0].id }
  } catch (e) {
    await client.query("ROLLBACK").catch(() => undefined)
    throw e
  } finally {
    client.release()
  }
}

/** New wording (or branded flag, or repeat override) for a question: version n+1. */
export async function addVersion(
  siteId: string,
  promptId: string,
  input: { text?: unknown; branded?: unknown; repeats?: unknown },
  by: string
): Promise<{ id: string; version: number }> {
  const text = cleanText(input.text)
  checkText(text)
  const repeats = input.repeats == null || input.repeats === "" ? null : Number(input.repeats)
  if (repeats != null && !(Number.isInteger(repeats) && repeats >= 1 && repeats <= 5)) throw new GeoError("Repeats must be 1–5, or empty for the site default.")
  const { rows: cur } = await seoDb().query(
    `SELECT v.version, v.text, v.branded, v.repeats, v.language, v.country FROM geo.prompt_versions v
      WHERE v.prompt_id = $1 AND v.site_id = $2 ORDER BY v.version DESC LIMIT 1`,
    [promptId, siteId]
  )
  const last = cur[0]
  if (!last) throw new GeoError("That question was not found.")
  const branded = input.branded === undefined ? last.branded : input.branded === true
  if (last.text === text && last.branded === branded && (last.repeats ?? null) === repeats) throw new GeoError("Nothing changed.")
  try {
    const { rows } = await seoDb().query(
      `INSERT INTO geo.prompt_versions (prompt_id, site_id, version, text, branded, language, country, repeats, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id, version`,
      [promptId, siteId, last.version + 1, text, branded, last.language, last.country, repeats, by]
    )
    await seoDb().query(`UPDATE geo.prompts SET updated_at = NOW() WHERE id = $1 AND site_id = $2`, [promptId, siteId])
    return rows[0]
  } catch (e: any) {
    if (e?.code === "23505") throw new GeoError("Someone else changed this question at the same moment. Reload and try again.")
    throw e
  }
}

export async function setPromptActive(siteId: string, promptId: string, active: boolean): Promise<void> {
  const { rowCount } = await seoDb().query(`UPDATE geo.prompts SET active = $3, updated_at = NOW() WHERE id = $1 AND site_id = $2`, [
    promptId,
    siteId,
    active,
  ])
  if (!rowCount) throw new GeoError("That question was not found.")
}

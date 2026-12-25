import { getOrdersDbPool } from "../orders/db"

/**
 * Lightweight OPS permissions (owner decision, 24 Dec 2026): named business permissions granted to
 * people by email, checked here in the backend on every sensitive write, and every such action
 * written to an append-only audit log. Deliberately not roles: a permission says what a person may
 * do, and the list stays short.
 *
 *   permissions.manage       grant and revoke these permissions
 *   features.manage          switch Offers or Stock tracking on or off
 *   offers.publish           publish, pause, resume and end campaigns
 *   offers.margin_override   publish a campaign despite a margin warning, with a reason
 *   stock.adjust             stock counts, adjustments, returns and stock settings
 *
 * Cancelling PranaJiva orders stays on its own list (orders.attention_settings), unchanged.
 *
 * ── The first grant ────────────────────────────────────────────────────────────────────────────
 * While nobody holds permissions.manage, any ACTIVE OPS user may grant it — to themselves, for the
 * owner to do once. The grant is audited, and from then on only holders can grant. Without this, the
 * only way in would be a database edit or a server setting.
 */

export type Permission =
  | "permissions.manage"
  | "features.manage"
  | "offers.publish"
  | "offers.margin_override"
  | "stock.adjust"

export const PERMISSIONS: { key: Permission; label: string; help: string }[] = [
  { key: "permissions.manage", label: "Manage permissions", help: "Grant and revoke these permissions." },
  { key: "features.manage", label: "Switch features", help: "Turn Offers or Stock tracking on or off." },
  { key: "offers.publish", label: "Publish offers", help: "Publish, pause, resume and end campaigns." },
  { key: "offers.margin_override", label: "Override margin warnings", help: "Publish despite a margin warning, with a reason." },
  { key: "stock.adjust", label: "Adjust stock", help: "Stock counts, adjustments, returns and stock settings." },
]

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[]; rowCount?: number | null }> }

export class PermissionError extends Error {
  status = 403
  code = "not_authorised"
  constructor(message: string) {
    super(message)
    this.name = "PermissionError"
  }
}

const clean = (email: string | null | undefined) => (email ?? "").trim().toLowerCase()

export async function isActiveOpsUser(email: string, db: Q = getOrdersDbPool()): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM baker_network.ops_users WHERE lower(email) = $1 AND is_active`,
    [clean(email)]
  )
  return rows.length > 0
}

export async function hasPermission(email: string | null | undefined, permission: Permission, db: Q = getOrdersDbPool()): Promise<boolean> {
  const e = clean(email)
  if (!e) return false
  const { rows } = await db.query(`SELECT ops_auth.has_permission($1, $2) AS ok`, [e, permission])
  return rows[0]?.ok === true
}

/** Throws unless the person is an active OPS user holding the permission. */
export async function requirePermission(email: string | null | undefined, permission: Permission, db: Q = getOrdersDbPool()): Promise<string> {
  const e = clean(email)
  const label = PERMISSIONS.find((p) => p.key === permission)?.label ?? permission
  if (!e || !(await isActiveOpsUser(e, db))) throw new PermissionError("Your OPS account is not active, so nothing was changed.")
  if (!(await hasPermission(e, permission, db))) {
    throw new PermissionError(`You need the "${label}" permission for this. Ask someone who can manage permissions.`)
  }
  return e
}

export async function audit(
  db: Q,
  actor: string,
  action: string,
  target: { kind?: string; id?: string | null } = {},
  detail: Record<string, unknown> = {}
): Promise<void> {
  await db.query(
    `INSERT INTO ops_auth.audit_log (actor, action, target_kind, target_id, detail) VALUES ($1, $2, $3, $4, $5)`,
    [clean(actor) || actor, action, target.kind ?? null, target.id ?? null, JSON.stringify(detail)]
  )
}

export async function grantPermission(input: { actorEmail: string; email: string; permission: Permission }): Promise<void> {
  const db = getOrdersDbPool()
  const actor = clean(input.actorEmail)
  const email = clean(input.email)
  if (!PERMISSIONS.some((p) => p.key === input.permission)) throw new PermissionError("Unknown permission.")
  if (!email.includes("@")) throw new PermissionError("Enter the person's OPS email address.")
  if (!(await isActiveOpsUser(actor, db))) throw new PermissionError("Your OPS account is not active, so nothing was changed.")
  if (!(await isActiveOpsUser(email, db))) throw new PermissionError("That email is not an active OPS account.")

  const client = await getOrdersDbPool().connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ops_auth.grants'))`)
    const { rows } = await client.query(
      `SELECT count(*)::int AS n FROM ops_auth.permission_grants g
         JOIN baker_network.ops_users u ON lower(u.email) = g.email AND u.is_active
        WHERE g.permission = 'permissions.manage' AND g.revoked_at IS NULL`
    )
    const bootstrap = rows[0].n === 0
    if (bootstrap) {
      if (input.permission !== "permissions.manage" || email !== actor) {
        throw new PermissionError('Nobody can manage permissions yet. First give yourself "Manage permissions".')
      }
    } else if (!(await hasPermission(actor, "permissions.manage", client))) {
      throw new PermissionError('You need the "Manage permissions" permission for this.')
    }
    const { rowCount } = await client.query(
      `INSERT INTO ops_auth.permission_grants (email, permission, granted_by) VALUES ($1, $2, $3)
       ON CONFLICT (email, permission) WHERE revoked_at IS NULL DO NOTHING`,
      [email, input.permission, actor]
    )
    if (rowCount) {
      await audit(client, actor, bootstrap ? "permission.bootstrap_grant" : "permission.grant", { kind: "person", id: email }, { permission: input.permission })
    }
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

export async function revokePermission(input: { actorEmail: string; email: string; permission: Permission }): Promise<void> {
  const db = getOrdersDbPool()
  const actor = await requirePermission(input.actorEmail, "permissions.manage", db)
  const email = clean(input.email)
  const client = await db.connect()
  try {
    await client.query("BEGIN")
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('ops_auth.grants'))`)
    if (input.permission === "permissions.manage") {
      const { rows } = await client.query(
        `SELECT count(*)::int AS n FROM ops_auth.permission_grants
          WHERE permission = 'permissions.manage' AND revoked_at IS NULL AND email <> $1`,
        [email]
      )
      if (rows[0].n === 0) throw new PermissionError("Someone must keep \"Manage permissions\". Grant it to another person first.")
    }
    const { rowCount } = await client.query(
      `UPDATE ops_auth.permission_grants SET revoked_at = NOW(), revoked_by = $3
        WHERE email = $1 AND permission = $2 AND revoked_at IS NULL`,
      [email, input.permission, actor]
    )
    if (rowCount) await audit(client, actor, "permission.revoke", { kind: "person", id: email }, { permission: input.permission })
    await client.query("COMMIT")
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

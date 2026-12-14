import { MigrationInterface, QueryRunner } from "typeorm"

/**
 * Starting wording for the four PranaJiva pillars (website switch-over, 14 Dec 2026).
 *
 * The pillars were created with no tagline or description, and the pillar pages now render from
 * them. This fills only what is still empty, so anything the owner has already written in OPS
 * (PranaJiva → Taxonomy → Structure) is never overwritten, and running it twice changes nothing.
 *
 * The wording is deliberately timeless: it never says a pillar is "in development" or "coming
 * soon". The storefront says that by itself while a pillar has no live products, so the text can't
 * go stale on the day the first product lands.
 */
export const PRANAJIVA_PILLAR_COPY_SQL = `
  WITH copy (slug, tagline, description) AS (
    VALUES
      ('nutrition-ayurveda',
       'Food and herbs, the first medicine',
       'Herbs taken as part of the daily diet, and classical Ayurvedic formulations for restoring balance. One herb to a jar, with everything that is in it printed on its page.'),
      ('personal-care',
       'Plant-based care for skin, hair and body',
       'Face packs, ubtans, hair-cleanse powders and massage oils made from whole herbs and pressed oils, with every ingredient listed. Several are used together as Abhyanga Snan, the traditional oil-and-bath ritual.'),
      ('wellness',
       'Traditional care for everyday wellbeing',
       'Ayurvedic preparations for the body''s quieter needs: self-massage, breast and chest care, menstrual comfort, and stress and sleep. Each one explained plainly, with how it is traditionally used.'),
      ('intimate-wellness',
       'Confidence and care, on Ayurvedic principles',
       'An intimate wellness range formulated on the same Ayurvedic principles as everything else we make, with the same care over what goes into it.')
  ),
  filled AS (
    UPDATE pranajiva.taxonomy_pillars p
       SET tagline     = COALESCE(NULLIF(btrim(p.tagline), ''), c.tagline),
           description = COALESCE(NULLIF(btrim(p.description), ''), c.description),
           updated_at  = NOW()
      FROM copy c
     WHERE p.slug = c.slug
       AND (NULLIF(btrim(p.tagline), '') IS NULL OR NULLIF(btrim(p.description), '') IS NULL)
    RETURNING p.slug
  )
  INSERT INTO pranajiva.taxonomy_changes (entity, entity_key, action, summary, actor_email)
  SELECT 'pillar', 'copy', 'update',
         'Starting wording added to ' || count(*) || ' pillar(s) with no tagline or description (website switch-over, 14 Dec 2026). Edit it in Structure.',
         'migration'
    FROM filled
  HAVING count(*) > 0;
`

/*
 * The product-label backfill (metadata.wellness_category = home pillar name) is deliberately NOT in
 * this migration. It changes what shoppers see on cards, so it is run as its own release step after
 * OPS is live and before the storefront switches: scripts/pranajiva-label-backfill.js.
 */

export class PranajivaPillarCopy1733200000000 implements MigrationInterface {
  name = "PranajivaPillarCopy1733200000000"

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(PRANAJIVA_PILLAR_COPY_SQL)
  }

  /* Wording, not structure: nothing to undo that OPS doesn't already own. */
  public async down(): Promise<void> {}
}
